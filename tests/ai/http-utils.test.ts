import { describe, it, expect, vi } from "vitest";
import { readLineStream } from "../../src/ai/http-utils.js";

function createReadableStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
}

describe("readLineStream", () => {
  it("parses lines correctly and invokes onLine for each complete line", async () => {
    const stream = createReadableStream(["line 1\nline 2\r\nline", " 3"]);
    const lines: string[] = [];

    await readLineStream(stream, (line) => {
      lines.push(line);
    });

    expect(lines).toEqual(["line 1", "line 2", "line 3"]);
  });

  it("handles trailing buffer that does not end with newline", async () => {
    const stream = createReadableStream(["hello world"]);
    const lines: string[] = [];

    await readLineStream(stream, (line) => {
      lines.push(line);
    });

    expect(lines).toEqual(["hello world"]);
  });

  it("aborts when signal is already aborted", async () => {
    const stream = createReadableStream(["line 1\n"]);
    const controller = new AbortController();
    controller.abort();

    await expect(
      readLineStream(stream, () => {}, controller.signal)
    ).rejects.toThrow("Stream aborted");
  });
});
