// Lint check "size-budget": the compiled block must fit in budget.maxLines, because every agent loads it
// into every session. See SPEC.md "Compiled block content".

/**
 * @param {{ lines: number, maxLines?: number }} block lines of the rendered block (renderBlock().lines)
 * @returns {import('./schema.js').Finding[]}
 */
export function checkBudget({ lines, maxLines = 200 }) {
  if (lines <= maxLines) return []
  return [{
    id: 'size-budget',
    severity: 'error',
    file: '.agentlore/',
    message: `compiled block is ${lines} lines, over budget.maxLines ${maxLines}; prune, merge or scope rules`,
  }]
}
