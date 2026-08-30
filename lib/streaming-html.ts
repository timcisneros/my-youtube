import { operationalEnvironment } from './runtime-config.js';
import type { RequestHandler } from 'express';
import logger from './logger.js';
import { incrementMetric } from './performance-metrics.js';

const DEFAULT_PAGE_STREAM_DEADLINE_MS = Math.max(1_000,
  Number(operationalEnvironment.PAGE_STREAM_DEADLINE_MS) || 25_000);
const STREAM_DOCUMENT_END = '</main><script src="/app.js"></script>\n</body>\n</html>';

function escapeHtmlText(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type StreamingHtmlOptions = {
  deadlineMs?: number;
};

function createStreamingHtmlMiddleware(options: StreamingHtmlOptions = {}): RequestHandler {
  const configuredDeadline = Number(options.deadlineMs);
  const deadlineMs = Number.isFinite(configuredDeadline) && configuredDeadline > 0
    ? Math.max(10, configuredDeadline)
    : DEFAULT_PAGE_STREAM_DEADLINE_MS;

  return (req, res, next) => {
    let streamDeadline: NodeJS.Timeout | null = null;
    const responseIsWritable = () => !res.writableEnded && !res.destroyed;
    const clearStreamDeadline = () => {
      if (!streamDeadline) return;
      clearTimeout(streamDeadline);
      streamDeadline = null;
    };
    const endStreamDocument = (html: string) => {
      if (!responseIsWritable()) return false;
      clearStreamDeadline();
      res.end(html + STREAM_DOCUMENT_END);
      return true;
    };
    res.on('finish', clearStreamDeadline);
    res.on('close', clearStreamDeadline);

    res.streamError = function (message: string) {
      return endStreamDocument(
        '<script>(function(){var loading=document.getElementById("today-loading");' +
        'if(loading)loading.remove();})();</script>' +
        `<div class="today-error" role="alert"><p class="error">${escapeHtmlText(message)}</p>` +
        '<button type="button" onclick="window.location.reload()">Try again</button></div>',
      );
    };

    res.flushShell = function (opts = {}) {
      return new Promise<void>((resolve, reject) => {
        res.set('Content-Type', 'text/html; charset=utf-8');
        res.set('X-Accel-Buffering', 'no');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express render callback signature
        req.app.render('partials/shell-start', { ...res.locals, ...opts }, (err: any, html: string) => {
          if (err) return reject(err);
          if (!responseIsWritable()) return resolve();
          res.write(html);
          if (typeof res.flush === 'function') res.flush();
          clearStreamDeadline();
          streamDeadline = setTimeout(() => {
            streamDeadline = null;
            if (!responseIsWritable()) return;
            incrementMetric('page_stream_timeouts_total', {
              kind: req.path === '/watch' ? 'watch' : 'page',
            });
            logger.warn('streamed page deadline exceeded', {
              path: req.path,
              duration: deadlineMs + 'ms',
            });
            res.streamError('This page took too long to load. Please try again.');
          }, deadlineMs);
          streamDeadline.unref?.();
          resolve();
        });
      });
    };

    res.streamContent = function (template: string, data = {}) {
      return new Promise<void>((resolve, reject) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Express render callback signature
        req.app.render(template, { ...res.locals, ...data }, (err: any, html: string) => {
          if (err) return reject(err);
          if (!responseIsWritable()) return resolve();
          clearStreamDeadline();
          res.end(html + '\n</body>\n</html>');
          resolve();
        });
      });
    };
    next();
  };
}

export { createStreamingHtmlMiddleware, DEFAULT_PAGE_STREAM_DEADLINE_MS };
