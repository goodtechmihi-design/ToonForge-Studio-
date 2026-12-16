import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import type { ProblemCode } from '@toonforge/shared';

/** An RFC 9457 problem the API returns as application/problem+json. */
export class ProblemError extends Error {
  constructor(
    public status: number,
    public code: ProblemCode,
    public title: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(title);
  }
}

export const notFound = (what = 'Resource') => new ProblemError(404, 'not_found', `${what} not found`);

export function errorHandler(err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof ProblemError) {
    return reply
      .status(err.status)
      .type('application/problem+json')
      .send({ type: `https://toonforge.studio/problems/${err.code}`, title: err.title, status: err.status, code: err.code, ...err.extra });
  }
  if (err instanceof ZodError) {
    return reply.status(400).type('application/problem+json').send({
      type: 'https://toonforge.studio/problems/validation_failed',
      title: 'Request is not valid',
      status: 400,
      code: 'validation_failed',
      errors: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  const status = (err as FastifyError).statusCode;
  if (status && status < 500) {
    return reply.status(status).type('application/problem+json').send({ type: 'about:blank', title: err.message, status, code: 'validation_failed' });
  }
  req.log.error(err);
  return reply.status(500).type('application/problem+json').send({ type: 'about:blank', title: 'Internal error', status: 500 });
}
