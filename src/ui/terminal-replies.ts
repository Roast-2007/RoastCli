/** Whole terminal replies, including the ESC-stripped form delivered by Ink. */
export function isTerminalReply(input: string): boolean {
  return /^(?:(?:\x1b)?\[(?:\?\d+u|[?>][\d;]*c|\?[\d;]+\$y|\d+;\d+R|[IO])|(?:\x1b)?\][^\x07\x1b]*(?:\x07|\x1b\\))+$/.test(input);
}
