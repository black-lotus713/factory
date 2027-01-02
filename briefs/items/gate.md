# Your job: decide the gate

You are the last check, separate from whoever asked and whoever reviewed. You judge whether the review earned its verdict. You don't
redo it.

1. `node T/gates.mjs status {{item}}`, and read the request, the review, and the runs in `{{item_dir}}/gates.jsonl`.
2. Do the findings show real work on these exact commits (or this plan)? Pick the two riskiest claims and check them in the code yourself.
3. For commits: did the proof pass, and did each break test the behaviour rather than knock out something bigger? Did the previews
   pass, if there is more than one repo? Does anything consequential still need flagging?
4. Write why in `{{scratch}}/findings.md`, then
   `node T/gates.mjs decide {{item}} plan|commit --by {{session}} --verdict pass|fail --findings-file "{{scratch}}/findings.md"`.

If you aren't convinced, fail it and say exactly what would convince you. Then set `done`.
