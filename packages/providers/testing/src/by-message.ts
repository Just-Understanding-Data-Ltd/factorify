/** What a fake agent says that is lent its tools by message. Node runs this too, so it imports nothing. */

interface Wanted {
  readonly name: string;
  readonly input: object;
}

/**
 * What it says to a message: a call, asked for the way the message says, or what the tool told it. It gives no
 * number to what it says, and leaves nothing out.
 */
export const answerByMessage = (message: string, { name, input }: Wanted): string => {
  const told = /<answer-(\w+) tool="\w+"(?: failed)?>\n([^]*?)\n<\/answer-\1>/.exec(message)?.[2];
  if (told !== undefined) return told;
  const mark = /<call-(\w+)>/.exec(message)?.[1];
  if (mark === undefined) return "It was given no tools";
  if (!message.includes(`\n${name}: `)) return `There is no tool ${name}`;
  return `Let me look.\n<call-${mark}>\n${JSON.stringify({ tool: name, input })}\n</call-${mark}>`;
};
