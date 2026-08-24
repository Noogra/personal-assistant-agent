import pino, { type LoggerOptions } from 'pino';

export type Logger = pino.Logger;

export function createLogger(opts: { level: string }): Logger {
  const base: LoggerOptions = {
    level: opts.level,
    base: { service: 'bot' },
  };

  if (process.env.NODE_ENV !== 'production') {
    base.transport = { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } };
  }

  return pino(base);
}
