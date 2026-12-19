# Polar CNC — the controller setting: LinuxCNC or NanoEls H4 (FreeCADCmd, no GUI; run by
# tests/freecad/run.sh).
#
# A polar Job (a plate with Pocket, Profile and Drilling) and a Wrap Job (a bar with one Polar
# Wrap), each posted for LinuxCNC and for the H4. The H4 has no Home All switches (its machine
# coordinates are wherever the steps were counted from) and no tool table, so its programs must
# have no G53 and no G43: the park before M6 stays in work coordinates (face: Z up to the highest
# Z of the program; Wrap: X out to X max). LinuxCNC programs stay as they were, and the cutting
# moves are the same for both.
#
# Copyright (c) 2026 Marioskiv
# https://github.com/Marioskiv/polar-cnc-converter
# SPDX-License-Identifier: MIT

import os
import re
import sys
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import OUT, REPO, check, fails, finish, log  # noqa: E402

sys.path.insert(0, os.path.join(REPO, "freecad"))
sys.path.insert(0, os.path.join(REPO, "freecad", "posts"))


def code(line):
    return line.split("(")[0].strip()


def before_m6(text):
    """The code lines between the last cutting move and the first M6."""
    lines = [code(l) for l in text.splitlines() if code(l)]
    i = next(k for k, l in enumerate(lines) if re.search(r"\bM0*6\b", l))
    j = i
    while j > 0 and not lines[j - 1].startswith("M5"):
        j -= 1
    return lines[j:i]


def moves(text):
    """The cutting moves (G1), as written."""
    return [code(l) for l in text.splitlines() if code(l).startswith("G1 ")]


def go():
    try:
        try:
            from PySide6.QtCore import QCoreApplication
        except ImportError:
            from PySide2.QtCore import QCoreApplication
        _app = QCoreApplication.instance() or QCoreApplication([])  # the converter's JS engine needs one
        import FreeCAD as App
        import Part
        from Path.Main import Job as PathJob
        import Path.Op.Drilling as Drilling
        import Path.Op.PocketShape as PocketShape
        import Path.Op.Profile as Profile
        import polar_linuxcnc_post as post
        from polarcnc import machine, polarwrap
        V = App.Vector

        # --- face: the plate of the H4's CAM tests, centred on the chuck axis, Z0 on top
        doc = App.newDocument("H4Face")
        shape = Part.makeBox(100, 80, 12)
        shape = shape.cut(Part.makeBox(30, 20, 5, V(15, 15, 7)))
        shape = shape.cut(Part.makeCylinder(4, 12, V(70, 25, 0)))
        shape.translate(V(-50, -40, -12))
        part = doc.addObject("Part::Feature", "Plate")
        part.Shape = shape
        doc.recompute()
        job = PathJob.Create("Job", [part], None)
        tc = job.Tools.Group[0]
        tc.HorizFeed, tc.VertFeed, tc.SpindleSpeed = "800 mm/min", "250 mm/min", 12000
        doc.recompute()
        model = job.Model.Group[0]

        def face(test):
            for k, f in enumerate(model.Shape.Faces, 1):
                if test(f):
                    return "Face%d" % k
        floor = face(lambda f: abs(f.CenterOfMass.z + 5) < 1e-6 and f.Area < 700)
        hole = face(lambda f: f.Surface.__class__.__name__ == "Cylinder" and abs(f.Surface.Radius - 4) < 1e-6)
        pk = PocketShape.Create("Pocket", parentJob=job)
        pk.Base = [(model, [floor])]
        pr = Profile.Create("Profile", parentJob=job)
        dr = Drilling.Create("Drill", parentJob=job)
        dr.Base = [(model, [hole])]
        doc.recompute()
        machine.add_settings(job)
        job.PolarXMax = 125
        doc.recompute()
        check(job.PolarController == machine.LINUXCNC and not machine.is_h4(job),
              "a new polar Job is for LinuxCNC (as before)")
        objs = [tc, pk, pr, dr]
        lin = post.export(objs, "-", "--no-show-editor")
        job.PolarController = machine.H4
        h4 = post.export(objs, "-", "--no-show-editor")
        check(lin is not None and h4 is not None, "face: both programs written")
        open(os.path.join(OUT, "face_linuxcnc.ngc"), "w").write(lin or "")
        open(os.path.join(OUT, "face_h4.ngc"), "w").write(h4 or "")
        if lin and h4:
            check(before_m6(lin)[-2:] == ["G53 G0 Z0", "G53 G0 X0"] and "G43 H1" in lin,
                  "face, LinuxCNC: park G53 Z0 then G53 X0, G43 H1 (unchanged): %s" % before_m6(lin))
            zmax = max(float(z) for z in re.findall(r"\bZ(-?[\d.]+)", "\n".join(code(l) for l in h4.splitlines())))
            check(before_m6(h4)[-1:] == ["G0 Z%.4f" % zmax],
                  "face, H4: park Z up to the highest Z of the program (%.4f): %s" % (zmax, before_m6(h4)))
            check(not re.search(r"\bG0*53\b|\bG0*43\b", "\n".join(code(l) for l in h4.splitlines())),
                  "face, H4: no G53 and no G43 anywhere")
            check("NanoEls H4: no tool table - at every M6 touch off Z" in h4, "face, H4: the touch-off note")
            check(moves(h4) == moves(lin) and len(moves(h4)) > 100,
                  "face: the same %d cutting moves for both" % len(moves(lin)))

        # --- wrap: the bar of wrap_test.py, stock D44
        doc2 = App.newDocument("H4Wrap")
        bar = doc2.addObject("Part::Feature", "Bar")
        s = Part.makeCylinder(20, 60)
        s = s.cut(Part.makeCylinder(30, 7, V(0, 0, 30)).cut(Part.makeCylinder(17, 7, V(0, 0, 30))))
        s = s.cut(Part.makeBox(10, 40, 10, V(16, -20, 42)))
        bar.Shape = s
        doc2.recompute()
        job2 = PathJob.Create("Job", [bar], None)
        tc2 = job2.Tools.Group[0]
        tc2.HorizFeed, tc2.VertFeed, tc2.SpindleSpeed = "600 mm/min", "200 mm/min", 12000
        doc2.recompute()
        machine.add_settings(job2)
        job2.PolarXMax = 125
        job2.PolarLayout = machine.WRAP
        job2.PolarWrapDiameter = 44
        op = polarwrap.Create("PolarWrap", parentJob=job2)
        doc2.recompute()
        check(len(op.Path.Commands) > 1000, "Polar Wrap made %d moves" % len(op.Path.Commands))
        objs = [tc2, op]
        check(post.export(objs, "-", "--no-show-editor") is None,
              "wrap, LinuxCNC, lengths not in X: refused (unchanged)")
        job2.PolarWrapToolLengthInX = True
        lin = post.export(objs, "-", "--no-show-editor")
        job2.PolarWrapToolLengthInX = False
        job2.PolarController = machine.H4
        h4 = post.export(objs, "-", "--no-show-editor")
        check(lin is not None and h4 is not None, "wrap: both programs written (H4 without the X column tick)")
        open(os.path.join(OUT, "wrap_linuxcnc.ngc"), "w").write(lin or "")
        open(os.path.join(OUT, "wrap_h4.ngc"), "w").write(h4 or "")
        if lin and h4:
            check(before_m6(lin)[-2:] == ["G0 X125.0000", "G53 G0 Z0"] and "G43 H1" in lin,
                  "wrap, LinuxCNC: X out, G53 Z0, G43 H1 (unchanged): %s" % before_m6(lin))
            check(before_m6(h4)[-1:] == ["G0 X125.0000"], "wrap, H4: park X out to X max only: %s" % before_m6(h4))
            check(not re.search(r"\bG0*53\b|\bG0*43\b", "\n".join(code(l) for l in h4.splitlines())),
                  "wrap, H4: no G53 and no G43 anywhere")
            check("touch off X (the radius) on a measured diameter" in h4, "wrap, H4: the touch-off note")
            check(moves(h4) == moves(lin), "wrap: the same %d cutting moves for both" % len(moves(lin)))
    except Exception:
        log.write(traceback.format_exc())
        fails.append("exception")
    finish()


go()
