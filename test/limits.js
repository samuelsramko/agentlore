// Wall-clock limits for the linear-time tests. A quadratic regression on these inputs takes seconds, so CI runners,
// which are slower and noisier than a laptop, get five times the budget without hiding one.
export const LINEAR_MS = process.env.CI ? 1000 : 200
