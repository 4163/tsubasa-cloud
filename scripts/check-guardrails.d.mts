export interface GuardrailViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
  detail?: string;
}

export function checkSourceText(relPathInput: string, sourceText: string): GuardrailViolation[];

export function runGuardrails(rootDir: string): {
  checkedCount: number;
  violations: GuardrailViolation[];
};
