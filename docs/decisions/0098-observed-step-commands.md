# 0098 - Carry observed command results into evidence review

GH #35 had a recorded successful signature probe in the same task plan but the next worker received only a model's description of it.
The reviewer and a recovering worker receive bounded command and result excerpts paired by the harness tool ID, with their source invocation.
These records show historical observations and never authorize running a command.
Only the assigned step's command results are eligible.
Prior evidence on the same base is eligible for a tool-free recovery report when the current candidate is clean and the previous report claimed all current criteria done.
An incomplete recovery report returns the missing evidence to the worker.
The usual project checks and independent review still decide whether the step advances.
