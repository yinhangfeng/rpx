import { processConditionals } from '@stacksjs/stx/conditionals'
import { processExpressions } from '@stacksjs/stx/expressions'

// Deliberately narrow JS boundary: backend TypeScript never follows STX's UI declarations.
// These are public STX processors, not a custom .stx extension handler or renderer.
export function renderProjectTemplate(template, context) {
  return processExpressions(processConditionals(template, context, 'project-view.stx'), context, 'project-view.stx')
}
