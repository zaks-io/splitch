/** One generated model file: `output` is relative to the package root. */
export interface Generator {
  readonly output: string;
  render(): string | Promise<string>;
}
