export class ReleaseIssue extends Error {
  constructor(code: string, message: string, cause?: unknown);
  readonly code: string;
  readonly requestId?: string;
  readonly stage?: string;
}

export function releaseStep<T>(code: string, action: () => Promise<T>): Promise<T>;
