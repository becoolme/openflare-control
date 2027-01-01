export class UpdateFailed extends Error {
  constructor(step, message, cause = undefined) {
    super(message)
    this.step = step
    this.cause = cause
  }
}
