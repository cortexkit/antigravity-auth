// The embedded JavaScript helper is not a public common-auth export and has no declaration.
declare module '*common-auth-embedded/util/any-signal.js' {
  export function combineAbortSignals(signals: readonly AbortSignal[]): {
    signal: AbortSignal
    dispose(): void
  }
}
