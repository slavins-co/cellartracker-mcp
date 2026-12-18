# Review instructions

Failure here means a release that breaks for installed users (a version
field out of sync, a stale bundle), a credential in a log, error or
fixture, or a wrong bottle count or date returned as fact. Always Important.

- When a number is parsed or defaulted, check that zero survives.
- When env or credential handling changes, check that what is written is
  what is read back, and that no value reaches an error message.
- Fixtures carry no real store names, hostnames or personal details.
- Skip package-lock.json, dist/, the .mcpb bundle, and what CI checks.
- A claim about behavior needs a file and a line as evidence.
- If a bug is part of a pattern, say so, so every case gets fixed.
- Style and naming are a Nit. Report five of those at most.
