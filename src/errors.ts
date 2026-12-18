/** 設定・引数・事前チェックのエラー（終了コード 2） */
export class PreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreflightError';
  }
}

/** fetch 自体が失敗した場合のエラー（一時的なエラーとしてリトライ対象にできる） */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** ストアAPIがエラーレスポンスを返した場合のエラー */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly context: string;

  constructor(context: string, status: number, body: unknown, detail: string) {
    super(`${context}: HTTP ${status}${detail ? ` (${detail})` : ''}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.context = context;
  }
}
