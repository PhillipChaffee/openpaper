const tooManyRequests = 429;

/** The service returned HTTP 429 for this request. */
export class ServiceRateLimited extends Error {}

/** Preserve the endpoint's public error message and identify a service rate limit.
 * @param status - HTTP status from the service response.
 * @param message - Public explanation supplied by the caller.
 * @returns Failure without response content or headers.
 */
export function serviceError(status: number, message: string) {
  return status === tooManyRequests
    ? new ServiceRateLimited(message)
    : Error(message);
}
