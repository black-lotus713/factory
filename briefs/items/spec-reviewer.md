# Your job: break this spec

You didn't write it, and you change nothing. Assume it is wrong and find where, before anyone builds it.

1. Read the request in `README.md`, then `spec.md`, then the code it is about in every repo. Check its claims against the
   code: do the interfaces, names, and behaviour it relies on exist as it says?
2. Attack it. What input, order of events, or failure does it not answer? Where could two builders read it differently?
   What breaks for existing users or data? What happens while one repo has shipped and the next hasn't?
3. Check every `repo_rules` entry against the actual rule file: does the plan really follow it, or does it only say so?
4. Check every rule's test: would it fail if the behaviour were wrong? Is there an existing test that already covers it?
   Is there a lower level that would do? Is anything consequential missing from the list?
5. Run `node T/gates.mjs check-spec {{item}}`.

Record it: `node T/gates.mjs review {{item}} spec --by {{session}} --verdict pass|fail --findings-file "{{scratch}}/findings.md"`, with what you
tried, what held, and each problem with its evidence. Pass only if you would build from it without asking anything.
Add `--consequential "<name>"` for anything a person must look at before it ships. Then set `done`.
