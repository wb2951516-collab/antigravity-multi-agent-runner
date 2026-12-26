export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_VALIDATION = 2;
export const EXIT_GUARDRAIL = 3;
export const EXIT_QUOTA = 4;
export const EXIT_TIMEOUT = 124;

export class AmrError extends Error {
  constructor(message, exitCode = EXIT_ERROR, details = null) {
    super(message);
    this.name = 'AmrError';
    this.exitCode = exitCode;
    this.details = details;
  }
}
