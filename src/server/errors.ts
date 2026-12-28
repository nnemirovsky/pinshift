// One error type for everything a caller did wrong. The message is a sentence that says what to do.

import type { ApiError } from '../shared/api.ts';

export type ErrorCode = ApiError['error']['code'];

const STATUS: Record<ErrorCode, number> = {
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  bad_request: 400,
  conflict: 409,
  too_large: 413,
  internal: 500,
};

export class ApiFailure extends Error {
  readonly code: ErrorCode;
  readonly status: number;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ApiFailure';
    this.code = code;
    this.status = STATUS[code];
  }

  toJSON(): ApiError {
    return { error: { code: this.code, message: this.message } };
  }
}

export const unauthorized = (message: string) => new ApiFailure('unauthorized', message);
export const forbidden = (message: string) => new ApiFailure('forbidden', message);
export const notFound = (message: string) => new ApiFailure('not_found', message);
export const badRequest = (message: string) => new ApiFailure('bad_request', message);
export const conflict = (message: string) => new ApiFailure('conflict', message);
export const tooLarge = (message: string) => new ApiFailure('too_large', message);
