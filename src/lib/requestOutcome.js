// True only when the server answered with a clear refusal (4xx). A lost
// connection or a gateway error proves nothing: the change may already be
// saved, so files it points to must not be deleted.
export function wasRejectedByServer(status) {
  return status >= 400 && status < 500 && status !== 408;
}
