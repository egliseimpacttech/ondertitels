export type MediaType = 'vtt' | 'text' | 'audio' | 'video' | string;

export type AppView = 'home' | 'live' | 'cinema' | 'workspace' | 'library' | 'admin';

export type FileSource =
  | { kind: 'local'; file: File }
  | { kind: 'library'; libraryId: string; name: string; folder?: string; linkedVideoId?: string };

export interface LibraryFolder {
  id: string;
  name: string;
  path: string;
  allowed_emails?: string[];
}

export interface LibraryFile {
  id: string;
  name: string;
  type: MediaType;
  size?: number;
  folder?: string;
  cinema_public?: boolean;
  linked_video_id?: string;
  language?: string;
  languages?: string[];
}

export interface LibraryListing {
  path: string;
  folders: LibraryFolder[];
  files: LibraryFile[];
}

export interface JobStatus {
  done: boolean;
  progress?: number;
  message?: string;
  error?: string;
  warning?: string;
  cancelled?: boolean;
  indeterminate?: boolean;
  eta_seconds?: number | null;
  detected_language?: string;
}

export interface CinemaLang {
  code: string;
  name: string;
}

export interface CinemaItem {
  id: string;
  title?: string;
  name?: string;
  description?: string;
  kind?: 'video' | 'ebook' | 'audio' | string;
  cover_url?: string;
  languages?: CinemaLang[];
  audio_languages?: CinemaLang[];
  updated_at?: number;
}

export interface CinemaCatalog {
  featured?: CinemaItem | null;
  videos?: CinemaItem[];
  ebooks?: CinemaItem[];
  audios?: CinemaItem[];
}

export interface CinemaMeta {
  file_type?: string;
  cinema_public?: boolean;
  cinema_title?: string;
  cinema_description?: string;
  cinema_cover_type?: string;
  cinema_cover_second?: number;
  cinema_has_cover?: boolean;
  cinema_subtitles?: Record<string, string>;
  cinema_audio_dubs?: Record<string, string>;
  published?: boolean;
}

export interface VttListItem {
  id: string;
  name: string;
  folder?: string;
  path?: string;
}

export const VIEW_PATHS: Record<AppView, string> = {
  home: '/accueil',
  live: '/traduction-live',
  cinema: '/cinema',
  workspace: '/workspace',
  library: '/bibliotheque',
  admin: '/administration',
};

export const PATH_TO_VIEW: Record<string, AppView> = {
  accueil: 'home',
  'traduction-live': 'live',
  cinema: 'cinema',
  workspace: 'workspace',
  bibliotheque: 'library',
  administration: 'admin',
};
