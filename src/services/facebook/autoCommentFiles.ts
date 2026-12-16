import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { isManagedAutoCommentImagePath, validateAutoCommentImageFile } from './AutoCommentImage';
import type { GroupPostVerification } from './FacebookAutoCommentService';

/** File name of a group-post check saved in Downloads: one file per run, never overwritten. */
export function groupPostsFileName(groupId: string, fetchedAt: number): string {
  const stamp = new Date(fetchedAt).toISOString().replace(/[:.]/g, '-');
  return `fb-group-${groupId}-${stamp}.json`;
}

/** Writes a group-post check as JSON into `dir` and returns the result with the file's path. */
export async function saveGroupPostsJson(
  result: GroupPostVerification,
  dir: string,
): Promise<GroupPostVerification & { filePath: string }> {
  await fs.promises.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, groupPostsFileName(result.groupId, result.fetchedAt));
  await fs.promises.writeFile(filePath, JSON.stringify(result, null, 2), 'utf8');
  return { ...result, filePath };
}

/**
 * Copies an image the user picked into the managed auto-comment image folder (the comment job and saveConfig only
 * accept images there). Returns the copy's absolute path; throws with a user-facing message if it is not a valid image.
 */
export async function importTemplateImage(sourcePath: string, imageDir: string): Promise<string> {
  const error = await validateAutoCommentImageFile(sourcePath);
  if (error) throw new Error(error);
  await fs.promises.mkdir(imageDir, { recursive: true });
  const dest = path.join(imageDir, `${Date.now()}-${randomUUID()}${path.extname(sourcePath).toLowerCase()}`);
  await fs.promises.copyFile(sourcePath, dest);
  return dest;
}

/** Absolute path of a saved template image, only if it is a valid image inside the managed folder. */
export async function resolveTemplateImage(absolutePath: string, imageDir: string): Promise<string> {
  if (!isManagedAutoCommentImagePath(absolutePath, imageDir)) throw new Error('Ảnh nằm ngoài thư mục được quản lý');
  const error = await validateAutoCommentImageFile(absolutePath, imageDir);
  if (error) throw new Error(error);
  return absolutePath;
}
