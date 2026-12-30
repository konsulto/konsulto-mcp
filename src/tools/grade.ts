import { ToolError } from '../errors/agent-actionable.js';

const LEVELS = ['low', 'medium', 'high'] as const;
type Level = (typeof LEVELS)[number];

// The same table as src/findings/grade.ts in konsulto-backend, which decides.
// Here it lets an agent hear about a contradiction before anything is written.
const MATRIX: Record<Level, Record<Level, string>> = {
  high: { low: 'medium', medium: 'high', high: 'critical' },
  medium: { low: 'low', medium: 'medium', high: 'high' },
  low: { low: 'informative', medium: 'low', high: 'medium' },
};

const cells = LEVELS.flatMap((impact) => LEVELS.map((likelihood) => ({ impact, likelihood, severity: MATRIX[impact][likelihood] })));

export const MATRIX_HELP =
  'Severity is not chosen: impactLevel and likelihood give it, by this table (impact + likelihood = severity): ' +
  cells.map((c) => `${c.impact} + ${c.likelihood} = ${c.severity}`).join(', ') +
  '. Judge the two, and the severity follows.';

type Grade = { severity?: string; likelihood?: Level; impactLevel?: Level };

/**
 * The grade to send: impact, likelihood and the severity they come to. Nothing
 * when none was given. A severity that they do not give is refused, so that the
 * agent judges again instead of telling the user one thing while another is stored.
 */
export function settledGrade({ severity, likelihood, impactLevel }: Grade): Grade {
  if (!severity && !likelihood && !impactLevel) return {};
  const giving = cells
    .filter((c) => c.severity === severity)
    .map((c) => `impactLevel ${c.impact} + likelihood ${c.likelihood}`)
    .join(', or ');
  if (!likelihood || !impactLevel) {
    throw new ToolError(
      'Nothing was written. Pass impactLevel and likelihood together: they give the severity. ' +
        (severity ? `${severity} is ${giving}.` : MATRIX_HELP),
    );
  }
  const graded = MATRIX[impactLevel][likelihood];
  if (severity && severity !== graded) {
    throw new ToolError(
      `Nothing was written. impactLevel ${impactLevel} + likelihood ${likelihood} is ${graded}, not ${severity}. ` +
        `${severity} is ${giving}. Judge again which is right for this finding, and tell the user the severity that follows.`,
    );
  }
  return { severity: graded, likelihood, impactLevel };
}
