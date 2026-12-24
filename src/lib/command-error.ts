export type CommandErrorCode =
  | 'CLI_USAGE_ERROR'
  | 'ENV_UNSUPPORTED'
  | 'NODE_VERSION_UNSUPPORTED'
  | 'NPM_NOT_FOUND'
  | 'CHROME_NOT_FOUND'
  | 'CONFIG_INVALID'
  | 'ARTICLE_UNAVAILABLE'
  | 'ARTICLE_PARSE_FAILED'
  | 'ARTICLE_UNSUPPORTED'
  | 'MANIFEST_INVALID'
  | 'QUOTE_NOT_FOUND'
  | 'PACK_ALREADY_EXISTS'
  | 'DERIVED_FILE_MODIFIED'
  | 'TRANSACTION_FAILED'
  | 'SOGOU_CAPTCHA'
  | 'SEARCH_UNAVAILABLE'
  | 'FEED_UNAVAILABLE'
  | 'FEED_PARSE_FAILED';

export class CommandError extends Error {
  constructor(
    public readonly code: CommandErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CommandError';
  }
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
