/** The extension could not be fetched, started or shown to work, so nothing about your page was tested. */
export class DarkReaderError extends Error {
  override readonly name: string = "DarkReaderError";
}
