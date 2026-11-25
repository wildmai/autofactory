# 0099 - Constrain step report IDs before generation

The real GH #35 recovery turn produced three evidenced claims but renamed AC1 to AC1-1, AC1-2 and AC1-3.
Its generic validation error did not identify that mismatch and the repair exceeded the invocation deadline.
Each step's WorkReport schema now enumerates its original criterion IDs.
Multiple criteria that share an ID require separate claims with that same ID.
Partial and blocked reports can still identify unmet criteria.
Semantic feedback lists unknown IDs or missing evidenced claims so a repair can target the precise error.
The normal checks and independent review continue to evaluate the evidence itself.

The same live worker reconstructed its scratch path with an extra workspace component and passed an MSYS /e/ path to native file tools.
The supplied scratch directory was correct.
Windows scratch guidance now includes the exact native path with forward slashes and distinguishes native paths from Bash paths.
It also explains dependency resolution for probes that live outside the project.
