# Compile-time contract fixtures

Runtime tests cannot see a type annotation. `ts-jest` here transpiles without
diagnostics, so a narrowed return type still passes every behavioural test while
making a public control unreachable — which is exactly how
`ReplicatedManifestStore` stayed "constructed but unusable" through
`openPearReplicatedIndex`.

These fixtures are **compiled, not run**. They pin the signatures that keep a
wired control reachable.

```sh
npm run validate:types
```

## When to add a fixture

Add one when the only thing making a control reachable is its type:

- a factory returns a base interface that omits an accessor the implementation
  has (the Pear index → `manifests()` case);
- a public entry re-exports a value whose *type* is the contract (a verifier,
  a codec, a branded id);
- a generic helper must preserve a literal/inferred type across packages.

If the property is observable at runtime, write a runtime test instead — this
directory is for what a test cannot assert.

## Rules

1. Import through the **public entry** (`@totemsdk/<pkg>/<subpath>`), never a
   relative path into `src`; the contract is the published surface.
2. Assert **exact** types with the `Equal` helper, not assignability alone:
   assignability accepts a narrower subtype and would not catch a future
   signature that quietly gains a required generic.
3. Keep the fixture free of runtime work. It is never executed; top-level
   `declare const` is the intended shape.
4. A fixture that fails for an unrelated reason is worse than none — keep the
   `include` list tight, and add package ambient `.d.ts` files explicitly when a
   dependency needs them.
