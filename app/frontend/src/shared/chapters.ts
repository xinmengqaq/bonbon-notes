/** 当前正文的只读视图；id 仅用于当前渲染周期的跳转。 */
export interface Chapter {
  id: number;
  title: string;
  level: number;
}

export interface ChapterSource {
  subscribe(listener: () => void): () => void;
  get(): { note: string; chapters: readonly Chapter[]; current: number | null };
  jump(id: number): void;
}
