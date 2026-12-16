import * as path from 'path';

export interface ServiceDataPaths {
  root: string;
  db: string;
  profiles: string;
  images: string;
  posts: string;
  lock: string;
  log: string;
}

/** Every file/dir the FB Service owns, derived from its data root. */
export function serviceDataPaths(root: string): ServiceDataPaths {
  return {
    root,
    db: path.join(root, 'fb-service.db'),
    profiles: path.join(root, 'browser-profiles'),
    images: path.join(root, 'auto-comment-images'),
    posts: path.join(root, 'group-posts'),
    lock: path.join(root, 'service.json'),
    log: path.join(root, 'fb-service.log'),
  };
}
