// What land-check reads from outside its decision core. Later slices add the forge range and the
// adapter port B6 implements; tests use fakes. Nothing behind these ports may decide a hold by itself.

export type Json =
  | null
  | boolean
  | number
  | string
  | readonly Json[]
  | { readonly [key: string]: Json };
