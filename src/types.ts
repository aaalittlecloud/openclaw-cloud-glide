/** Shared structural types used across the plugin modules. */

export type Logger = {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error?: (msg: string) => void;
};

/** Keep verbose diagnostics out of normal host logs when debug is unavailable. */
export function logDebug(logger: Logger, message: string): void {
  logger.debug?.(message);
}

/** Preserve error visibility for lightweight test hosts that only expose warn. */
export function logError(logger: Logger, message: string): void {
  if (logger.error) logger.error(message);
  else logger.warn(message);
}
