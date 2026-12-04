# Solver

`worker/main.ts` is a **mock**: it plays arbitrary words. No solving logic exists.
`types.ts` sketches the Phase 3 strategy interface.

Everything here runs in a sandboxed process and may import only from `src/shared`.
See `docs/solver-jobs.md` for the boundary, the protocol and how to add a real solver.
