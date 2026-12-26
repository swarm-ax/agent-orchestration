/**
 * Slice C commands carried by the native binary. All 21 `SLICE_C_COMMANDS` compile under scriptc
 * 0.5.2 now that shared locks use SQLite (`#618`), so this module re-exports the full table from
 * `slice-c.ts`.
 */
export { dispatchSliceC as dispatchSliceCNative, isSliceC as isSliceCNative } from "./slice-c.ts";
