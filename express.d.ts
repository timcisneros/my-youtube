declare module 'express-session' {
  interface SessionData {
    userId: string;
    accountVersion?: number;
    cloudflareAccessSubject?: string;
    playbackQueue?: ReturnType<typeof import('./lib/playback-queue.js').activatePlaybackQueue>;
    watchPlaybackAttemptId?: string;
    watchPlaybackStartedAt?: number;
  }
}

declare global {
  namespace Express {
    interface Request {
      cloudflareAccess?: {
        subject: string;
        email: string;
        issuer: string;
        audience: string;
      };
    }

    interface Application {
      extractionRateCheck?: (ip: string, videoId?: string, speculative?: boolean) => Promise<boolean>;
    }

    interface Response {
      flushShell(opts?: Record<string, unknown>): Promise<void>;
      streamContent(template: string, data?: Record<string, unknown>): Promise<void>;
      streamError(message: string): boolean;
    }
  }
}

export {};
