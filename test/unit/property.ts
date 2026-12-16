import fc from "fast-check"

/**
 * fast-check with the settings every property test shares.
 *
 * Each run uses a new random seed. When a property fails, fast-check prints the seed, the path
 * and the shrunk counterexample; replay it with `FC_SEED=<seed> FC_PATH=<path> bun test <file>`.
 * Raise the number of inputs per property with `FC_NUM_RUNS`, e.g. `FC_NUM_RUNS=10000`.
 */
const seed = process.env.FC_SEED
const path = process.env.FC_PATH

fc.configureGlobal({
  numRuns: Number(process.env.FC_NUM_RUNS ?? 100),
  includeErrorInReport: true,
  ...(seed !== undefined ? { seed: Number(seed) } : {}),
  ...(path !== undefined ? { path } : {}),
})

export { fc }
