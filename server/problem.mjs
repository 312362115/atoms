export class Problem extends Error {
  constructor(status, message, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

export const pausedApplication=(status=503)=>new Problem(status,'应用已暂停，恢复后可以继续使用','APP_PAUSED');
