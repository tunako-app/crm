import { type ArgumentsHost, Catch, type ExceptionFilter, HttpStatus, Logger } from '@nestjs/common';
import type { Response } from 'express';
import { PeerError } from './clients/http';

/**
 * Another app, Invoicerr or the company register refusing or not answering is a 502 with our own words and the other
 * side's status, never its text or its address (a message could name a host or hold a key).
 */
@Catch(PeerError)
export class PeerExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: PeerError, host: ArgumentsHost): void {
    this.log.warn(`${err.app} answered ${err.status}`);
    host
      .switchToHttp()
      .getResponse<Response>()
      .status(HttpStatus.BAD_GATEWAY)
      .json({
        statusCode: 502,
        error: 'upstream',
        code: 'upstream',
        message: `${err.app} refused the request or did not answer`,
        upstream: { app: err.app, status: err.status },
      });
  }
}
