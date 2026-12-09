import { contentKey } from "../station/dedupe.js";
import { parseRecord, recordKind, type CaptureRecord } from "../station/schema.js";
import {
  decodeFrameBody,
  encodeFrameBody,
  escapeBytes,
  FRAME_HEADER,
  FRAME_TRAILER,
  GROUP_FORMAT_VERSION,
  GROUP_KIND,
  groupFrameBytes,
  sha256,
  type Span,
} from "./frames.js";

export {
  GROUP_KIND,
  GROUP_FORMAT_VERSION,
  MAX_GROUP_MEMBERS,
  groupFrameBytes,
  groupBytes,
  encodeGroupContainer,
} from "./frames.js";

/** One parsed member of a group frame. */
export interface GroupMemberParse {
  index: number;
  kind: number | null;
  status: "ok" | "fault";
  /** Physical file range of this member's encoded body inside the incoming file. */
  span: Span | null;
  record?: CaptureRecord;
  /** Content identity of the parsed member (same across formats/re-encodings). */
  contentKey?: string;
  /** Machine code for a bad member (wire fault code or "schema"). */
  code?: string;
  message?: string;
}

export interface GroupParse {
  format: number;
  count: number;
  members: GroupMemberParse[];
  /** Set when the container itself cannot be traversed. */
  containerCode?: string;
  containerMessage?: string;
}

/**
 * Resolve the literal byte range of a member body slice inside the capture
 * file. `offsets[d]` is the absolute start offset of the raw encoding of
 * decoded outer-body byte d; encodings are contiguous, so the next decoded
 * byte's start is this member's physical end.
 */
function memberSpan(
  offsets: readonly number[],
  bodyStart: number,
  bodyEnd: number,
  memberBody: Buffer,
): Span {
  const from = offsets[bodyStart] ?? 0;
  const to = offsets[bodyEnd] ?? from + escapeBytes(memberBody).length;
  return { from, to, sha256: sha256(escapeBytes(memberBody)) };
}

/**
 * Parse the decoded body of a kind-6 frame. The outer frame CRC has already
 * passed before this function runs. Every member is decoded independently so a
 * single bad member can be named by its order index and byte range while the
 * remaining members stay usable.
 */
export function parseGroupFrame(body: Buffer, offsets: readonly number[]): GroupParse {
  const result: GroupParse = { format: 0, count: 0, members: [] };
  const failContainer = (code: string, message: string): GroupParse => {
    result.containerCode = code;
    result.containerMessage = message;
    return result;
  };

  if (body.length < FRAME_HEADER + FRAME_TRAILER) {
    return failContainer("short_frame", "group frame body is too short");
  }
  const kind = body[1]!;
  if (kind !== GROUP_KIND) {
    return failContainer("not_group", "frame kind " + kind + " is not a group");
  }
  const payloadSize = body.readUInt16BE(2);
  if (body.length !== FRAME_HEADER + payloadSize + FRAME_TRAILER) {
    return failContainer("length_mismatch", "group frame length does not match its body");
  }
  const container = body.subarray(FRAME_HEADER, FRAME_HEADER + payloadSize);
  if (container.length < 3) {
    return failContainer("group_truncated", "group container header is incomplete");
  }
  const format = container[0]!;
  const count = container.readUInt16BE(1);
  result.format = format;
  result.count = count;
  if (format !== GROUP_FORMAT_VERSION) {
    return failContainer("unsupported_group_version", "unsupported group format version " + format);
  }

  let cursor = 3;
  for (let index = 0; index < count; index++) {
    if (cursor + 2 > container.length) {
      result.members.push({
        index, kind: null, status: "fault", span: null,
        code: "group_member_header", message: "member length prefix is missing",
      });
      break;
    }
    const memberLength = container.readUInt16BE(cursor);
    cursor += 2;
    const bodyStart = FRAME_HEADER + cursor;
    const bodyEnd = bodyStart + memberLength;
    if (memberLength < FRAME_HEADER + FRAME_TRAILER || bodyEnd > FRAME_HEADER + payloadSize) {
      result.members.push({
        index, kind: null, status: "fault", span: null,
        code: "group_member_length",
        message: "member " + index + " length " + memberLength + " escapes the group container",
      });
      break;
    }

    const memberBody = body.subarray(bodyStart, bodyEnd);
    const span = memberSpan(offsets, bodyStart, bodyEnd, memberBody);
    const decoded = decodeFrameBody(memberBody);
    if (!decoded.ok) {
      result.members.push({
        index, kind: memberBody[1] ?? null, status: "fault", span,
        code: decoded.code, message: "member " + index + " failed " + decoded.code,
      });
      cursor += memberLength;
      continue;
    }
    try {
      const record = parseRecord(decoded.kind, decoded.value);
      result.members.push({
        index, kind: decoded.kind, status: "ok", span, record,
        contentKey: contentKey(record),
      });
    } catch (error) {
      result.members.push({
        index, kind: decoded.kind, status: "fault", span, code: "schema",
        message: "member " + index + ": " + (error as Error).message,
      });
    }
    cursor += memberLength;
  }
  return result;
}

/** Encode one validated capture record as a member frame body. */
export function memberBodyFromRecord(record: CaptureRecord): Buffer {
  const kind = recordKind[record.type];
  return encodeFrameBody(kind, Buffer.from(JSON.stringify(record), "utf8"));
}

/** Build a complete kind-6 wire frame packing the given records in order. */
export function groupRecordsFrame(records: readonly CaptureRecord[]): Buffer {
  return groupFrameBytes(records.map(memberBodyFromRecord));
}

/** Common aliases for callers that name the codec differently. */
export const encodeGroup = groupFrameBytes;
export const encodeGroupFrame = groupFrameBytes;
export const decodeGroup = parseGroupFrame;
export const parseGroup = parseGroupFrame;
