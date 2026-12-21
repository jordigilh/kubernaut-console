/** Type declarations for the ESM Dex token helper the driver imports
 * dynamically on the token-based live lane (Playwright's transpiler does
 * not read .d.mts for a sibling import — this exists for standalone
 * typecheck runs; the driver also carries a local cast). */
export declare const DEX_DEFAULTS: {
  dexUrl: string;
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  scope: string;
};
export declare function fetchDexToken(overrides?: Partial<typeof DEX_DEFAULTS>): Promise<string>;
