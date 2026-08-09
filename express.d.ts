declare module 'express-session' {
  interface SessionData {
    userId: string;
    cloudflareAccessSubject?: string;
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

    interface Response {
      flushShell(opts?: Record<string, unknown>): Promise<void>;
      streamContent(template: string, data?: Record<string, unknown>): Promise<void>;
      streamError(message: string): boolean;
    }
  }
}

declare module 'express-serve-static-core' {
  interface Application {
    extractionRateCheck?: (ip: string, videoId?: string) => boolean;
  }
}

export {};
