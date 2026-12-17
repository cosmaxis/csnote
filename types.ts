export enum NoteType {
  TEXT = 'TEXT',
  TASK = 'TASK',
  IDEA = 'IDEA',
  CODE = 'CODE',
}

export interface Note {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  type: NoteType;
  pinned: boolean;
  tags: string[];
}

export type WorkspaceView = 'all' | 'pinned' | 'recent' | NoteType;

export type SortOrder = 'updated' | 'created' | 'title';

export interface AiResponse {
  answer: string;
  relatedNoteIds: string[];
}
