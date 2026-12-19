# Polar CNC — test of the FreeCAD addon in a real FreeCAD (run by tests/freecad/run.sh).
#
# Builds a CAM Job on a disk centred on the chuck axis, makes it polar with the toolbar command,
# posts it with polar_linuxcnc and checks: the post is offered in the Job, the output is polar,
# it is exactly what the converter makes of FreeCAD's own LinuxCNC output (run.sh compares it with
# the Node converter), a Job without X Max or without a spindle speed is refused and no file is
# written, every tool change is preceded by the park (G53 Z0, G53 X0) and followed by M3, the
# spindle is off at the end, and the whole golden set converts byte for byte inside FreeCAD's
# JavaScript engine.
#
# Copyright (c) 2026 Marioskiv
# https://github.com/Marioskiv/polar-cnc-converter
# SPDX-License-Identifier: MIT

import json
import os
import re
import sys
import traceback

import FreeCAD as App
import FreeCADGui as Gui
from PySide import QtCore, QtGui

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import REPO, OUT, build_job, check, fails, finish, log, pump, catch_messages  # noqa: E402


def op_policy(doc, job):
    from Path.Main import Job as PathJob
    from polarcnc import policy
    import Path.Op.PocketShape as PocketShape
    import Path.Op.MillFacing as MillFacing
    import Path.Op.Adaptive as Adaptive
    # a second, ordinary Job in the same document
    other = PathJob.Create("Ordinary", [doc.getObject("Disk")], None)
    doc.recompute()
    # 2.20.0: nothing is greyed out in a polar Job (only warnings); the Wrap Job still is
    free = [n for n in ("CAM_Pocket3D", "CAM_Surface", "CAM_MillFacing", "CAM_Waterline")
            if n in Gui.listCommands()]
    check("CAM_MillFacing" in free, "FreeCAD's Facing exists in this FreeCAD: %s" % free)

    def active(sel):
        Gui.Selection.clearSelection()
        Gui.Selection.addSelection(sel)
        policy._cache[0] = 0.0
        return {n: Gui.Command.get(n).isActive() for n in free + ["CAM_Profile", "CAM_Adaptive"]}

    a = active(job)
    check(all(a.values()), "polar Job selected: nothing greyed out %s" % a)
    a = active(job.Operations.Group[0])
    check(all(a.values()), "an operation of the polar Job selected: nothing greyed out %s" % a)
    a = active(other)
    check(all(a.values()), "ordinary Job selected: everything active %s" % a)

    # defaults and warnings for new operations of the polar Job
    obs = policy._observer[0]
    # created with the names the CAM toolbar commands use: the Job's defaults are looked up by them
    face = MillFacing.Create("MillFacing", parentJob=job)
    pocket = PocketShape.Create("Pocket Shape", parentJob=job)
    ofacing = MillFacing.Create("MillFacing", parentJob=other)
    doc.recompute()
    pump(200)
    check(face.ClearingPattern == next(p for p in policy.SPIRALS if p in face.getEnumerationsOfProperty("ClearingPattern")),
          "polar Job: new Facing is the first spiral FreeCAD offers (%s)" % face.ClearingPattern)
    check(pocket.ClearingPattern == "Offset", "polar Job: new Pocket is Offset (%s)" % pocket.ClearingPattern)
    check(ofacing.ClearingPattern == "ZigZag", "ordinary Job keeps FreeCAD's default (%s)"
          % ofacing.ClearingPattern)
    check(any("bounding rectangle" in m for m in obs._said.get((doc.Name, face.Name)) or []),
          "FreeCAD's Facing in a polar Job -> a warning (air on round stock, slow near the centre)")
    pocket.ClearingPattern = "ZigZag"
    pump(200)
    said = obs._said.get((doc.Name, pocket.Name)) or []
    check(any("ZigZag" in m and "Offset" in m for m in said), "ZigZag in polar Job -> warning %s" % said)
    ad = Adaptive.Create("Adaptive", parentJob=job)
    pump(200)
    check(any("Adaptive" in m for m in obs._said.get((doc.Name, ad.Name)) or []), "Adaptive -> warning")
    oad = Adaptive.Create("Adaptive", parentJob=other)
    pump(200)
    check(not obs._said.get((doc.Name, oad.Name)), "no warnings in an ordinary Job")
    # a Job whose operation defaults hold an older choice list (Face without Spiral, as in
    # Marios's file: "'Spiral' is not part of the enumeration ... MillFacingClearingPattern")
    ss = other.SetupSheet
    if not hasattr(ss, "MillFacingClearingPattern"):
        ss.addProperty("App::PropertyEnumeration", "MillFacingClearingPattern", "Op MillFacing")
    ss.MillFacingClearingPattern = ["ZigZag", "Bidirectional", "Directional"]
    ops = policy.apply_defaults(other)
    check(ss.MillFacingClearingPattern in policy.SPIRALS and "MillFacing" in ops,
          "older choice list in the Job's defaults: brought up to date, Face default a spiral (%s, %s)"
          % (ss.MillFacingClearingPattern, ops))
    # XYZ and XZC never mixed up: a polar Job with an ordinary post is warned about
    plain = next((p for p in ("linuxcnc", "linuxcnc_legacy") if p in job.getEnumerationsOfProperty("PostProcessor")), None)
    if plain:
        job.PostProcessor = plain
        pump(200)
        said = obs._said.get((doc.Name, job.Name)) or []
        check(any("X Y Z" in m for m in said), "polar Job with the %s post -> warning: %s" % (plain, said))
        job.PostProcessor = "polar_linuxcnc"
        pump(200)
        check(not obs._said.get((doc.Name, job.Name)), "back to polar_linuxcnc: no warning")


def go():
    try:
        Gui.activateWorkbench("CAMWorkbench")
        import Path.Preferences
        from Path.Post.Processor import PostProcessorFactory
        posts = Path.Preferences.allEnabledLegacyPostProcessors()
        check("polar_linuxcnc" in posts, "polar_linuxcnc is offered for Jobs: %s" % posts)
        check("PolarCNC_MachineSettings" in Gui.listCommands(), "toolbar command registered")
        grp = App.ParamGet("User parameter:BaseApp/Workbench/CAMWorkbench/Toolbar/PolarCNC")
        check(grp.GetString("PolarCNC_MachineSettings", "") != "", "Polar CNC toolbar in CAM")

        doc, job, ops = build_job()
        check(all(len(o.Path.Commands) > 5 for o in ops), "operations have paths")

        # warnings must not open dialogs during the test
        msgs = []
        catch_messages(msgs)

        Gui.Selection.addSelection(job)
        Gui.runCommand("PolarCNC_MachineSettings")
        check(job.PostProcessor == "polar_linuxcnc", "the command chose the polar post")
        check(hasattr(job, "PolarXMax") and job.PolarXMax.Value == 0, "X Max added, not guessed")
        job.PostProcessorArgs = "--no-show-editor"

        # 1. without X Max: refused, nothing to write
        res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
        check(res and res[0][1] is None, "no X Max -> no file")
        check(msgs and "X Axis Max" in msgs[-1], "no X Max -> message: %r" % (msgs[-1:] or ""))

        # 2. no feed in the tool controller: refused with the line, as on the web page
        job.PolarXMax = 125
        job.Tools.Group[0].SpindleSpeed = 12000
        doc.recompute()
        res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
        check(res and res[0][1] is None and "without a feed rate" in msgs[-1],
              "no feed -> refused: %r" % msgs[-1][:120])

        # 3. no spindle speed: no M3 would start it after the tool change -> refused
        tc = job.Tools.Group[0]
        tc.HorizFeed, tc.VertFeed = 600, 200
        tc.SpindleSpeed = 0
        doc.recompute()
        res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
        check(res and res[0][1] is None and "spindle stopped" in msgs[-1],
              "no spindle speed -> refused: %r" % msgs[-1][:120])

        # 4. polar output
        tc.SpindleSpeed, tc.SpindleDir = 12000, "Forward"
        doc.recompute()
        res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
        polar = res[0][1] if res else None
        check(polar is not None, "polar output written")
        if polar:
            open(os.path.join(OUT, "polar.ngc"), "w").write(polar)
            lines = polar.splitlines()
            m6 = [i for i, l in enumerate(lines) if l.split("(")[0].strip().startswith("M6")]
            check(m6 and all(lines[i - 3:i - 1] == ["G53 G0 Z0", "G53 G0 X0"] for i in m6),
                  "before every M6: Z to the park (G53 Z0), then X to the centre (G53 X0): %s"
                  % [lines[i - 4:i + 1] for i in m6[:1]])
            # 2.28.0: right before M6 what to touch off with the new cutter, with the value
            top = job.Stock.Shape.BoundBox.ZMax
            want = "touch off Z on the stock top with the tool end: Z %.3f" % top
            check(all(lines[i - 1].startswith("(MSG, T") and want in lines[i - 1]
                      and lines[i - 1].count("(") == 1 and lines[i - 1].endswith(")") for i in m6),
                  "before every M6 a message: the tool and Z on the stock top: %s" % [lines[i - 1] for i in m6[:1]])
            job.PolarToolChangeMessage = False
            res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
            check(res and "(MSG," not in res[0][1], "Polar Tool Change Message off: no message")
            job.PolarToolChangeMessage = True
            check(all(any(l.startswith("M3 S12000") for l in lines[i:i + 6]) for i in m6),
                  "after every M6 the spindle starts again (M3 S12000)")
            end = [i for i, l in enumerate(lines) if l.split("(")[0].strip() in ("M2", "M30")]
            state = None
            for l in lines[:end[0] if end else len(lines)]:
                c = l.split("(")[0].upper()
                if re.search(r"\bM0*[34]\b", c):
                    state = "on"
                elif re.search(r"\bM0*5\b", c):
                    state = "off"
            check(end and state == "off", "the spindle is off (M5) before the end of the program")
            check("( Polar G-code - G93 inverse time" in polar, "converter header")
            check("G93" in lines and "G8" in lines, "G93 and G8 (X radius)")
            moves = [l for l in lines if l.startswith(("G0", "G1")) and not l.startswith("G0 Z")]
            check(not any(" Y" in l for l in moves), "no Y in any move")
            check(any(" C" in l for l in moves), "C moves present")
            check(max(float(w[1:]) for l in moves for w in l.split() if w.startswith("X")) <= 125,
                  "X within X Max")
        job.PolarToolChangePark = False
        res = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc").export()
        check(res and res[0][1] and "G53" not in res[0][1], "Tool Change Park off: no G53 park moves")
        job.PolarToolChangePark = True
        # the milling program FreeCAD itself writes for the same Job, for run.sh to convert with Node
        import polarcnc.machine as machine
        from polarcnc import program
        objs = PostProcessorFactory.get_post_processor(job, "polar_linuxcnc")._buildPostList()[0][1]
        open(os.path.join(OUT, "cartesian.ngc"), "w").write(
            program.cartesian(objs, job.PostProcessorArgs))
        json.dump(machine.options(job), open(os.path.join(OUT, "options.json"), "w"))

        # 5. the golden set through FreeCAD's JavaScript engine
        from polarcnc import bridge
        G = json.load(open(os.path.join(REPO, "tests", "fixtures", "golden.json")))
        dia = {"real": 6, "wide": 6, "alt": 10}
        same = 0
        for key, want in G["outputs"].items():
            on, mode, pn = key.split("|")
            opts = dict(G["options"][on], centerMode=mode)
            try:
                got = bridge.convert("(T1 D=%d)\n" % dia[on] + G["programs"][pn], opts)
            except bridge.ConverterError as e:
                got = "refused: %s" % e
            same += got == want
        check(same == len(G["outputs"]), "golden %d/%d identical in FreeCAD" % (same, len(G["outputs"])))
        # 6. a polar Job: nothing greyed out, polar defaults, warnings
        op_policy(doc, job)
    except Exception:
        log.write(traceback.format_exc())
        fails.append("exception")
    finish()


QtCore.QTimer.singleShot(3000, go)
