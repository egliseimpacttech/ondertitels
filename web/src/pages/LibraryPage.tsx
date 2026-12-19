import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import {
  Copy,
  Download,
  Film,
  FolderPlus,
  Minimize2,
  MoreVertical,
  Pencil,
  Plus,
  Trash2,
  Upload,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '@/context/AuthContext';
import { Button } from '@/components/ui/Button';
import { JobResult } from '@/components/ui/JobResult';
import { Modal } from '@/components/ui/Modal';
import {
  apiBase,
  apiFetch,
  apiJson,
  downloadViaApi,
  fetchLibraryFileBlob,
  uploadMultipartWithProgress,
} from '@/lib/api';
import { ensureIdToken } from '@/lib/firebase';
import { runBackgroundUpload } from '@/lib/backgroundUploads';
import { runJob, type JobProgress } from '@/lib/jobs';
import { uploadLibraryFile } from '@/lib/libraryUpload';
import { CINEMA_LANG_ROWS } from '@/lib/languages';
import { WorkspacePage } from './WorkspacePage';
import { CinemaPage } from './CinemaPage';
import type { CinemaMeta, LibraryFile, LibraryFolder, LibraryListing, VttListItem } from '@/types';
import { VIEW_PATHS } from '@/types';

type CinemaSubtitleSelection = { language: string; vttId: string };
type CinemaAudioSelection = { language: string; audioId: string };

export function LibraryPage() {
  const { isAdmin } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab');
  const activeTab = requestedTab === 'editor' || requestedTab === 'public' ? requestedTab : 'files';
  const [path, setPath] = useState('');
  const [data, setData] = useState<LibraryListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [compressionProgress, setCompressionProgress] = useState<JobProgress | null>(null);
  const [compressionError, setCompressionError] = useState<string | null>(null);
  const [compressingFileId, setCompressingFileId] = useState<string | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const [optionalName, setOptionalName] = useState('');
  const [folderModal, setFolderModal] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [folderEmails, setFolderEmails] = useState('');
  const [videoModal, setVideoModal] = useState<{ id: string; name: string; url: string } | null>(null);
  const [cinemaModal, setCinemaModal] = useState(false);
  const [cinemaFileId, setCinemaFileId] = useState('');
  const [cinemaFileType, setCinemaFileType] = useState('video');
  const [cinemaPublished, setCinemaPublished] = useState(false);
  const [cinemaTitle, setCinemaTitle] = useState('');
  const [cinemaDesc, setCinemaDesc] = useState('');
  const [coverType, setCoverType] = useState<'frame' | 'upload'>('frame');
  const [coverSecond, setCoverSecond] = useState('0');
  const [coverFile, setCoverFile] = useState<File | null>(null);
  const [existingCoverUrl, setExistingCoverUrl] = useState<string | null>(null);
  const [vttOptions, setVttOptions] = useState<VttListItem[]>([]);
  const [subs, setSubs] = useState<CinemaSubtitleSelection[]>([]);
  const [audioOptions, setAudioOptions] = useState<VttListItem[]>([]);
  const [audioDubs, setAudioDubs] = useState<CinemaAudioSelection[]>([]);
  const [cinemaSaveError, setCinemaSaveError] = useState<string | null>(null);
  const [cinemaSaving, setCinemaSaving] = useState(false);
  const [dragFileId, setDragFileId] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const listing = await apiJson<LibraryListing>(
        `${apiBase}/api/library?path=${encodeURIComponent(path)}`,
      );
      setData(listing);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erreur');
    }
  }, [path]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    return () => {
      if (existingCoverUrl) URL.revokeObjectURL(existingCoverUrl);
    };
  }, [existingCoverUrl]);

  useEffect(() => {
    const close = (event: Event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.file-actions')) {
        setMenuId(null);
      }
    };
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, []);

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    setError(null);
    setUploadNotice(null);
    let usedLocalBackup = false;
    let storageBackendKnown = true;
    try {
      await runBackgroundUpload(
        list.length === 1 ? list[0].name : `${list.length} fichiers`,
        async (report) => {
          const totalBytes = list.reduce((total, file) => total + file.size, 0);
          let completedBytes = 0;
          for (let i = 0; i < list.length; i++) {
            const file = list[i];
            const name = list.length === 1 ? optionalName.trim() : '';
            const result = await uploadLibraryFile(
              file,
              path,
              name,
              (fileProgress, message) => {
                const loaded = file.size * fileProgress / 100;
                const pct = totalBytes
                  ? ((completedBytes + loaded) / totalBytes) * 100
                  : 0;
                report(pct, `Fichier ${i + 1}/${list.length} — ${file.name} — ${message}`);
              },
            );
            if (result.storage_backend === 'local') usedLocalBackup = true;
            if (!result.storage_backend) storageBackendKnown = false;
            completedBytes += file.size;
          }
        },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Erreur');
      return;
    }
    setUploadNotice(
      usedLocalBackup
        ? 'Google Cloud indisponible : au moins un fichier a été enregistré dans la sauvegarde locale.'
        : storageBackendKnown
          ? 'Tous les fichiers sont enregistrés dans Google Cloud.'
          : 'Téléversement terminé.',
    );
    setOptionalName('');
    await load();
  }

  async function createFolder() {
    if (!folderName.trim()) return;
    const fd = new FormData();
    fd.append('name', folderName.trim());
    fd.append('parent', path);
    if (isAdmin && folderEmails.trim()) fd.append('allowed_emails', folderEmails.trim());
    await apiJson(`${apiBase}/api/library/folder`, { method: 'POST', body: fd });
    setFolderModal(false);
    setFolderName('');
    setFolderEmails('');
    await load();
  }

  async function moveFile(fileId: string, targetFolder: string) {
    const fd = new FormData();
    fd.append('folder', targetFolder);
    await apiJson(`${apiBase}/api/library/file/${encodeURIComponent(fileId)}/move`, {
      method: 'POST',
      body: fd,
    });
    await load();
  }

  async function compressVideo(file: LibraryFile) {
    if (compressingFileId) return;
    const confirmed = window.confirm(
      `Compresser et remplacer « ${file.name} » ? La qualité peut diminuer. ` +
        'L’original ne sera remplacé que si la compression réussit et produit un fichier plus petit.',
    );
    if (!confirmed) return;

    setCompressionError(null);
    setCompressionProgress(null);
    setUploadNotice(null);
    setCompressingFileId(file.id);
    try {
      await runJob({
        endpoint: `/api/library/file/${encodeURIComponent(file.id)}/compress`,
        formData: new FormData(),
        downloadName: file.name,
        startMessage: 'Préparation de la compression vidéo sur le serveur…',
        onProgress: setCompressionProgress,
      });
      setUploadNotice('Vidéo compressée et remplacée par une version plus petite.');
      await load();
    } catch (e) {
      setCompressionError(e instanceof Error ? e.message : 'Échec de la compression vidéo.');
    } finally {
      setCompressingFileId(null);
    }
  }

  async function openCinema(file: LibraryFile) {
    if (!['video', 'text', 'audio'].includes(file.type)) {
      alert('Le service de streaming accepte seulement des vidéos, textes et audios.');
      return;
    }
    setCinemaFileId(file.id);
    setCoverFile(null);
    setExistingCoverUrl(null);
    setCinemaSaveError(null);
    try {
      const meta = await apiJson<CinemaMeta>(`${apiBase}/api/library/file/${file.id}/cinema`);
      setCinemaFileType(meta.file_type || file.type);
      setCinemaPublished(Boolean(meta.cinema_public));
      setCinemaTitle(meta.cinema_title || '');
      setCinemaDesc(meta.cinema_description || '');
      setCoverType(meta.cinema_cover_type === 'upload' ? 'upload' : 'frame');
      setCoverSecond(String(meta.cinema_cover_second ?? 0));
      const savedSubs = Object.entries(meta.cinema_subtitles || {}).map(([language, vttId]) => ({
        language,
        vttId,
      }));
      setSubs(savedSubs.length ? savedSubs : [{ language: '', vttId: '' }]);
      if (meta.cinema_has_cover) {
        try {
          const coverResponse = await apiFetch(
            `${apiBase}/api/cinema/cover/${encodeURIComponent(file.id)}?v=${Date.now()}`,
          );
          if (coverResponse.ok) {
            setExistingCoverUrl(URL.createObjectURL(await coverResponse.blob()));
          }
        } catch {
          setExistingCoverUrl(null);
        }
      }
      if ((meta.file_type || file.type) === 'video') {
        const [vttData, audioData] = await Promise.all([
          apiJson<{ items?: VttListItem[]; files?: VttListItem[] }>(
            `${apiBase}/api/library/vtt-list`,
          ),
          apiJson<{ items?: VttListItem[] }>(`${apiBase}/api/library/audio-list`),
        ]);
        setVttOptions(vttData.items || vttData.files || []);
        const nextAudioOptions = audioData.items || [];
        setAudioOptions(nextAudioOptions);
        const savedAudioDubs = Object.entries(meta.cinema_audio_dubs || {})
          .map(([language, audioId]) => ({ language, audioId }))
          .filter((row) => nextAudioOptions.some((option) => option.id === row.audioId));
        if (savedAudioDubs.length) {
          setAudioDubs(savedAudioDubs);
        } else {
          const videoStem = file.name.replace(/\.[^.]+$/, '').toLowerCase();
          const inferred = nextAudioOptions.flatMap((option) => {
            if ((option.folder || '') !== path) return [];
            const match = /^(.*)_dub_([a-z]{2,3})$/i.exec(
              option.name.replace(/\.[^.]+$/, ''),
            );
            return match && match[1].toLowerCase() === videoStem
              ? [{ language: match[2].toLowerCase(), audioId: option.id }]
              : [];
          });
          setAudioDubs(inferred.length ? inferred : [{ language: '', audioId: '' }]);
        }
      } else {
        setVttOptions([]);
        setAudioOptions([]);
        setAudioDubs([]);
      }
      setCinemaModal(true);
    } catch (e) {
      alert(e instanceof Error ? e.message : 'Erreur');
    }
  }

  function updateSubtitleRow(index: number, patch: Partial<CinemaSubtitleSelection>) {
    setSubs((rows) => rows.map((row, rowIndex) =>
      rowIndex === index ? { ...row, ...patch } : row,
    ));
  }

  function addSubtitleRow() {
    setSubs((rows) => [...rows, { language: '', vttId: '' }]);
  }

  function removeSubtitleRow(index: number) {
    setSubs((rows) => {
      const next = rows.filter((_, rowIndex) => rowIndex !== index);
      return next.length ? next : [{ language: '', vttId: '' }];
    });
  }

  function updateAudioRow(index: number, patch: Partial<CinemaAudioSelection>) {
    setAudioDubs((rows) => rows.map((row, rowIndex) =>
      rowIndex === index ? { ...row, ...patch } : row,
    ));
  }

  function addAudioRow() {
    setAudioDubs((rows) => [...rows, { language: '', audioId: '' }]);
  }

  function removeAudioRow(index: number) {
    setAudioDubs((rows) => {
      const next = rows.filter((_, rowIndex) => rowIndex !== index);
      return next.length ? next : [{ language: '', audioId: '' }];
    });
  }

  async function saveCinema(publish: boolean) {
    setCinemaSaveError(null);
    if (
      publish &&
      subs.some((row) => Boolean(row.language) !== Boolean(row.vttId))
    ) {
      setCinemaSaveError('Choisissez une langue et un fichier VTT pour chaque ligne commencée.');
      return;
    }
    if (
      publish &&
      audioDubs.some((row) => Boolean(row.language) !== Boolean(row.audioId))
    ) {
      setCinemaSaveError('Choisissez une langue et un fichier audio pour chaque ligne commencée.');
      return;
    }

    const selectedSubs: Record<string, string> = {};
    for (const row of subs) {
      if (row.language && row.vttId) selectedSubs[row.language] = row.vttId;
    }
    const selectedAudioDubs: Record<string, string> = {};
    for (const row of audioDubs) {
      if (row.language && row.audioId) selectedAudioDubs[row.language] = row.audioId;
    }
    const fd = new FormData();
    fd.append('public', publish ? 'true' : 'false');
    fd.append('title', cinemaTitle);
    fd.append('description', cinemaDesc);
    fd.append('cover_type', coverType);
    fd.append('cover_second', coverSecond);
    fd.append('subtitles_json', JSON.stringify(selectedSubs));
    fd.append('audio_dubs_json', JSON.stringify(selectedAudioDubs));
    if (coverType === 'upload' && coverFile) fd.append('cover_file', coverFile);
    setCinemaSaving(true);
    try {
      await uploadMultipartWithProgress(
        `${apiBase}/api/library/file/${cinemaFileId}/cinema`,
        fd,
      );
      setCinemaModal(false);
      await load();
      alert(
        publish
          ? cinemaPublished
            ? 'Mise à jour enregistrée dans le service de streaming.'
            : 'Publié dans le service de streaming.'
          : 'Retiré uniquement du lien public. Le fichier reste dans la Bibliothèque.',
      );
    } catch (e) {
      setCinemaSaveError(e instanceof Error ? e.message : 'Échec de la publication.');
    } finally {
      setCinemaSaving(false);
    }
  }

  async function openItem(file: LibraryFile) {
    if (file.type === 'vtt' || file.type === 'text') {
      const blob = await fetchLibraryFileBlob(file.id);
      const text = await blob.text();
      sessionStorage.setItem(
        'workspace_prefill',
        JSON.stringify({ content: text, filename: file.name }),
      );
      navigate(VIEW_PATHS.workspace);
      return;
    }
    if (file.type === 'video') {
      const tok = await ensureIdToken();
      if (!tok) return;
      setVideoModal({
        id: file.id,
        name: file.name,
        url: `${apiBase}/api/library/file/${encodeURIComponent(file.id)}?token=${encodeURIComponent(tok)}`,
      });
    } else {
      await downloadViaApi(`${apiBase}/api/library/file/${file.id}`, file.name);
    }
  }

  const parts = path ? path.split('/') : [];

  if (activeTab === 'editor') {
    return (
      <div className="page page--wide">
        <h1 style={{ marginTop: 0 }}>Bibliothèque</h1>
        <div className="toolbar" role="tablist" aria-label="Sections de la bibliothèque">
          <Button
            variant="secondary"
            role="tab"
            aria-selected={false}
            onClick={() => setSearchParams({})}
          >
            Fichiers
          </Button>
          <Button role="tab" aria-selected onClick={() => setSearchParams({ tab: 'editor' })}>
            Éditeur vidéo
          </Button>
          <Button
            variant="secondary"
            role="tab"
            aria-selected={false}
            onClick={() => setSearchParams({ tab: 'public' })}
          >
            Service de streaming
          </Button>
        </div>
        <WorkspacePage embedded onFileSaved={() => void load()} />
      </div>
    );
  }

  if (activeTab === 'public') {
    return (
      <div className="page page--wide">
        <h1 style={{ marginTop: 0 }}>Bibliothèque</h1>
        <div className="toolbar" role="tablist" aria-label="Sections de la bibliothèque">
          <Button
            variant="secondary"
            role="tab"
            aria-selected={false}
            onClick={() => setSearchParams({})}
          >
            Fichiers
          </Button>
          <Button
            variant="secondary"
            role="tab"
            aria-selected={false}
            onClick={() => setSearchParams({ tab: 'editor' })}
          >
            Éditeur vidéo
          </Button>
          <Button role="tab" aria-selected>
            Service de streaming
          </Button>
        </div>
        <CinemaPage embedded />
      </div>
    );
  }

  return (
    <div className="page page--wide">
      <h1 style={{ marginTop: 0 }}>Bibliothèque</h1>
      <div className="toolbar" role="tablist" aria-label="Sections de la bibliothèque">
        <Button role="tab" aria-selected onClick={() => setSearchParams({})}>
          Fichiers
        </Button>
        <Button
          variant="secondary"
          role="tab"
          aria-selected={false}
          onClick={() => setSearchParams({ tab: 'editor' })}
        >
          Éditeur vidéo
        </Button>
        <Button
          variant="secondary"
          role="tab"
          aria-selected={false}
          onClick={() => setSearchParams({ tab: 'public' })}
        >
          Service de streaming
        </Button>
      </div>
      <p style={{ color: 'rgba(12,22,18,0.65)' }}>
        Gérez vos fichiers et choisissez s’ils restent privés ou sont publiés dans le service de streaming partageable.
        Glissez un fichier vers un dossier pour le déplacer.
      </p>

      <div className="toolbar">
        <Button variant="secondary" onClick={() => setFolderModal(true)}>
          <FolderPlus size={16} /> Nouveau dossier
        </Button>
        <input
          className="inline-input"
          style={{ minWidth: 260, flex: 1 }}
          value={optionalName}
          onChange={(e) => setOptionalName(e.target.value)}
          placeholder="Nom facultatif pour un seul fichier"
        />
        <input
          ref={uploadRef}
          type="file"
          multiple
          accept=".vtt,.txt,.mp3,.mp4,.wav,.m4a,.webm,.ogg"
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) void uploadFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <Button variant="secondary" onClick={() => uploadRef.current?.click()}>
          <Upload size={16} /> Téléverser
        </Button>
      </div>

      <div className="breadcrumb">
        <span
          className={dragFileId ? 'lib-drop' : ''}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (dragFileId) void moveFile(dragFileId, '');
            setDragFileId(null);
          }}
        >
          <button type="button" onClick={() => setPath('')}>
            Racine
          </button>
        </span>
        {parts.map((p, i) => {
          const next = parts.slice(0, i + 1).join('/');
          return (
            <span
              key={next}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (dragFileId) void moveFile(dragFileId, next);
                setDragFileId(null);
              }}
            >
              {' / '}
              <button type="button" onClick={() => setPath(next)}>
                {p}
              </button>
            </span>
          );
        })}
      </div>

      {error ? <div className="message error">{error}</div> : null}
      {uploadNotice ? <div className="message" role="status">{uploadNotice}</div> : null}
      {compressionProgress ? (
        <JobResult progress={compressionProgress} error={compressionError} />
      ) : null}

      <div className="file-list">
        {!data?.folders.length && !data?.files.length ? (
          <div className="empty-msg">Ce dossier est vide.</div>
        ) : null}

        {(data?.folders || []).map((folder) => (
          <FolderRow
            key={folder.id}
            folder={folder}
            menuOpen={menuId === folder.id}
            isAdmin={isAdmin}
            onOpenMenu={(e) => {
              e.stopPropagation();
              setMenuId((id) => (id === folder.id ? null : folder.id));
            }}
            onOpen={() => setPath(folder.path)}
            onDragOver={() => undefined}
            onDrop={() => {
              if (dragFileId) void moveFile(dragFileId, folder.path);
              setDragFileId(null);
            }}
            onDelete={async () => {
              if (!confirm('Supprimer ce dossier ?')) return;
              await apiFetch(`${apiBase}/api/library/folder/${folder.id}`, { method: 'DELETE' });
              await load();
            }}
            onRename={async () => {
              const name = prompt('Nouveau nom du dossier', folder.name);
              if (!name) return;
              const fd = new FormData();
              fd.append('name', name);
              await apiJson(`${apiBase}/api/library/folder/${folder.id}/rename`, {
                method: 'POST',
                body: fd,
              });
              await load();
            }}
            onDuplicate={async () => {
              await apiJson(`${apiBase}/api/library/folder/${folder.id}/duplicate`, { method: 'POST' });
              await load();
            }}
            onPermissions={
              isAdmin
                ? async () => {
                    const emailsStr = prompt(
                      'Adresses e-mail autorisées (séparées par des virgules)',
                      (folder.allowed_emails || []).join(', '),
                    );
                    if (emailsStr === null) return;
                    const fd = new FormData();
                    fd.append('allowed_emails', emailsStr);
                    await apiJson(`${apiBase}/api/library/folder/${folder.id}/permissions`, {
                      method: 'POST',
                      body: fd,
                    });
                    await load();
                  }
                : undefined
            }
          />
        ))}

        {(data?.files || []).map((file) => (
          <FileRow
            key={file.id}
            file={file}
            menuOpen={menuId === file.id}
            dragging={dragFileId === file.id}
            onOpenMenu={(e) => {
              e.stopPropagation();
              setMenuId((id) => (id === file.id ? null : file.id));
            }}
            onDragStart={() => setDragFileId(file.id)}
            onDragEnd={() => setDragFileId(null)}
            onOpen={() => void openItem(file)}
            onEdit={() => {
              if (file.type !== 'video') return;
              sessionStorage.setItem(
                'workspace_video_prefill',
                JSON.stringify({ videoId: file.id, name: file.name, folder: path }),
              );
              setSearchParams({ tab: 'editor' });
            }}
            onDownload={() => void downloadViaApi(`${apiBase}/api/library/file/${file.id}`, file.name)}
            onDelete={async () => {
              if (!confirm('Supprimer ce fichier ?')) return;
              await apiFetch(`${apiBase}/api/library/file/${file.id}`, { method: 'DELETE' });
              await load();
            }}
            onRename={async () => {
              const name = prompt('Nouveau nom', file.name);
              if (!name) return;
              const fd = new FormData();
              fd.append('name', name);
              await apiJson(`${apiBase}/api/library/file/${file.id}/rename`, {
                method: 'POST',
                body: fd,
              });
              await load();
            }}
            onDuplicate={async () => {
              await apiJson(`${apiBase}/api/library/file/${file.id}/duplicate`, { method: 'POST' });
              await load();
            }}
            onCinema={() => void openCinema(file)}
            onCompress={() => void compressVideo(file)}
            compressionBusy={!!compressingFileId}
          />
        ))}
      </div>

      <Modal open={folderModal} title="Nouveau dossier" onClose={() => setFolderModal(false)}>
        <label className="field">
          <span>Nom</span>
          <input value={folderName} onChange={(e) => setFolderName(e.target.value)} />
        </label>
        {isAdmin ? (
          <label className="field">
            <span>E-mails autorisés (optionnel)</span>
            <input
              value={folderEmails}
              onChange={(e) => setFolderEmails(e.target.value)}
              placeholder="a@x.com, b@y.com"
            />
          </label>
        ) : null}
        <div className="modal-actions">
          <Button onClick={() => void createFolder()}>Créer</Button>
          <Button variant="secondary" onClick={() => setFolderModal(false)}>
            Annuler
          </Button>
        </div>
      </Modal>

      <Modal
        open={!!videoModal}
        title={videoModal?.name || 'Vidéo'}
        onClose={() => setVideoModal(null)}
        wide
      >
        {videoModal ? (
          <video src={videoModal.url} controls playsInline style={{ width: '100%', maxHeight: '70vh', background: '#000' }} />
        ) : null}
      </Modal>

      <Modal
        open={cinemaModal}
        title={cinemaPublished ? 'Modifier le service de streaming' : 'Visibilité dans le service de streaming'}
        onClose={() => setCinemaModal(false)}
        dark
        wide
        footer={
          <>
            <Button disabled={cinemaSaving} onClick={() => void saveCinema(true)}>
              {cinemaPublished
                ? 'Enregistrer les modifications'
                : '                Publier dans le service de streaming (inclure dans le lien)'}
            </Button>
            {cinemaPublished ? (
              <Button
                variant="secondary"
                disabled={cinemaSaving}
                onClick={() => void saveCinema(false)}
              >
                Retirer uniquement du lien public
              </Button>
            ) : null}
            <Button variant="secondary" disabled={cinemaSaving} onClick={() => setCinemaModal(false)}>
              Annuler
            </Button>
          </>
        }
      >
        <p className="cinema-subtitle-help">
          {cinemaPublished
            ? 'Ce contenu est visible via le lien public. Le retirer du lien ne supprime pas le fichier de la Bibliothèque.'
            : 'Privé : le fichier reste dans la Bibliothèque pour les utilisateurs autorisés, mais n’apparaît pas dans le lien public.'}
        </p>
        {cinemaPublished ? (
          <p className="cinema-subtitle-help">
            Le fichier déjà dans la Bibliothèque est conservé. Modifier cette fiche ne le téléverse
            pas une nouvelle fois.
          </p>
        ) : null}
        <label className="field">
          <span>Titre affiché dans le service de streaming</span>
          <input
            value={cinemaTitle}
            onChange={(e) => setCinemaTitle(e.target.value)}
            placeholder="Laissez vide pour utiliser le nom du fichier"
          />
        </label>
        <label className="field">
          <span>Description</span>
          <textarea rows={3} value={cinemaDesc} onChange={(e) => setCinemaDesc(e.target.value)} />
        </label>
        {cinemaFileType === 'video' ? (
          <>
            <label className="field">
              <span>Couverture</span>
              <select
                value={coverType}
                onChange={(e) => setCoverType(e.target.value as 'frame' | 'upload')}
              >
                <option value="frame">Image extraite à la seconde…</option>
                <option value="upload">Téléverser une image</option>
              </select>
            </label>
            {coverType === 'frame' ? (
              <label className="field">
                <span>Seconde</span>
                <input
                  type="number"
                  min={0}
                  step={0.1}
                  value={coverSecond}
                  onChange={(e) => setCoverSecond(e.target.value)}
                />
              </label>
            ) : (
              <label className="field">
                <span>Image</span>
                <input
                  type="file"
                  accept="image/*"
                  onChange={(e) => setCoverFile(e.target.files?.[0] || null)}
                />
                {existingCoverUrl ? (
                  <div style={{ marginTop: 8 }}>
                    <img
                      src={existingCoverUrl}
                      alt="Couverture actuelle"
                      style={{ maxWidth: 220, maxHeight: 124, borderRadius: 8, objectFit: 'cover' }}
                    />
                    <div className="cinema-subtitle-help">
                      Couverture actuelle enregistrée. Aucun nouveau fichier n'est nécessaire.
                    </div>
                  </div>
                ) : null}
              </label>
            )}
            <div className="panel-title" style={{ marginTop: 16, fontSize: '0.95rem' }}>
              Sous-titres
            </div>
            <p className="cinema-subtitle-help">
              Choisissez un fichier VTT et sa langue. Cette langue sera proposée aux spectateurs.
            </p>
            <div className="cinema-subtitle-list">
              {subs.map((row, index) => (
                <div className="cinema-subtitle-row" key={index}>
                  <label className="field">
                    <span>Langue</span>
                    <select
                      value={row.language}
                      onChange={(e) => updateSubtitleRow(index, { language: e.target.value })}
                    >
                      <option value="">Choisir une langue</option>
                      {CINEMA_LANG_ROWS.map((lang) => (
                        <option
                          key={lang.code}
                          value={lang.code}
                          disabled={subs.some(
                            (other, otherIndex) =>
                              otherIndex !== index && other.language === lang.code,
                          )}
                        >
                          {lang.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Fichier VTT</span>
                    <select
                      value={row.vttId}
                      onChange={(e) => updateSubtitleRow(index, { vttId: e.target.value })}
                    >
                      <option value="">Choisir un fichier VTT</option>
                      {vttOptions.map((v) => (
                        <option
                          key={v.id}
                          value={v.id}
                          disabled={subs.some(
                            (other, otherIndex) =>
                              otherIndex !== index && other.vttId === v.id,
                          )}
                        >
                          {v.folder ? `${v.folder}/` : ''}{v.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="cinema-subtitle-remove"
                    onClick={() => removeSubtitleRow(index)}
                    disabled={subs.length === 1}
                    aria-label={`Supprimer la ligne de sous-titres ${index + 1}`}
                  >
                    <Trash2 size={15} />
                  </Button>
                </div>
              ))}
            </div>
            <Button variant="secondary" size="sm" onClick={addSubtitleRow}>
              <Plus size={15} /> Ajouter des sous-titres
            </Button>
            <div className="panel-title" style={{ marginTop: 16, fontSize: '0.95rem' }}>
              Audio doublage
            </div>
            <p className="cinema-subtitle-help">
              Associez une piste audio et sa langue. Les spectateurs pourront choisir cette piste.
            </p>
            {!audioOptions.length ? (
              <div className="empty-msg">Aucun fichier audio dans la Bibliothèque.</div>
            ) : null}
            <div className="cinema-subtitle-list">
              {audioDubs.map((row, index) => (
                <div className="cinema-subtitle-row" key={index}>
                  <label className="field">
                    <span>Langue</span>
                    <select
                      value={row.language}
                      onChange={(event) => updateAudioRow(index, { language: event.target.value })}
                    >
                      <option value="">Choisir une langue</option>
                      {CINEMA_LANG_ROWS.map((lang) => (
                        <option
                          key={lang.code}
                          value={lang.code}
                          disabled={audioDubs.some(
                            (other, otherIndex) =>
                              otherIndex !== index && other.language === lang.code,
                          )}
                        >
                          {lang.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Fichier audio</span>
                    <select
                      value={row.audioId}
                      onChange={(event) => updateAudioRow(index, { audioId: event.target.value })}
                    >
                      <option value="">Choisir un fichier audio</option>
                      {audioOptions.map((audio) => (
                        <option
                          key={audio.id}
                          value={audio.id}
                          disabled={audioDubs.some(
                            (other, otherIndex) =>
                              otherIndex !== index && other.audioId === audio.id,
                          )}
                        >
                          {audio.folder ? `${audio.folder}/` : ''}{audio.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="cinema-subtitle-remove"
                    onClick={() => removeAudioRow(index)}
                    disabled={audioDubs.length === 1}
                    aria-label={`Supprimer la ligne d’audio ${index + 1}`}
                  >
                    <Trash2 size={15} />
                  </Button>
                </div>
              ))}
            </div>
            <Button variant="secondary" size="sm" onClick={addAudioRow}>
              <Plus size={15} /> Ajouter un audio doublage
            </Button>
          </>
        ) : null}
        {cinemaSaveError ? <div className="message error">{cinemaSaveError}</div> : null}
      </Modal>
    </div>
  );
}

function FolderRow({
  folder,
  menuOpen,
  isAdmin,
  onOpenMenu,
  onOpen,
  onDrop,
  onDelete,
  onRename,
  onDuplicate,
  onPermissions,
}: {
  folder: LibraryFolder;
  menuOpen: boolean;
  isAdmin: boolean;
  onOpenMenu: (e: MouseEvent) => void;
  onOpen: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDelete: () => void;
  onRename: () => void;
  onDuplicate: () => void;
  onPermissions?: () => void;
}) {
  return (
    <div
      className="file-item"
      onDragOver={(e) => {
        e.preventDefault();
        e.currentTarget.classList.add('drag-over');
      }}
      onDragLeave={(e) => e.currentTarget.classList.remove('drag-over')}
      onDrop={(e) => {
        e.preventDefault();
        e.currentTarget.classList.remove('drag-over');
        onDrop();
      }}
    >
      <div className="file-icon">📁</div>
      <div className="file-name" onClick={onOpen}>
        {folder.name}
      </div>
      <div className="file-actions">
        <Button variant="secondary" size="sm" onClick={onOpenMenu}>
          <MoreVertical size={14} />
        </Button>
        {menuOpen ? (
          <div className="menu-dropdown" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="menu-item-btn" onClick={onOpen}>
              Ouvrir
            </button>
            <button type="button" className="menu-item-btn" onClick={onRename}>
              <Pencil size={14} /> Renommer
            </button>
            <button type="button" className="menu-item-btn" onClick={onDuplicate}>
              <Copy size={14} /> Dupliquer
            </button>
            {isAdmin && onPermissions ? (
              <button type="button" className="menu-item-btn" onClick={onPermissions}>
                Permissions
              </button>
            ) : null}
            <button type="button" className="menu-item-btn" onClick={onDelete}>
              <Trash2 size={14} /> Supprimer
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function FileRow({
  file,
  menuOpen,
  dragging,
  onOpenMenu,
  onDragStart,
  onDragEnd,
  onOpen,
  onEdit,
  onDownload,
  onDelete,
  onRename,
  onDuplicate,
  onCinema,
  onCompress,
  compressionBusy,
}: {
  file: LibraryFile;
  menuOpen: boolean;
  dragging: boolean;
  onOpenMenu: (e: MouseEvent) => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onOpen: () => void;
  onEdit: () => void;
  onDownload: () => void;
  onDelete: () => void;
  onRename: () => void;
  onDuplicate: () => void;
  onCinema: () => void;
  onCompress: () => void;
  compressionBusy: boolean;
}) {
  const icon =
    file.type === 'vtt' ? '📄' : file.type === 'text' ? '📝' : file.type === 'audio' ? '🎵' : '🎬';
  return (
    <div
      className={`file-item ${dragging ? 'dragging' : ''}`}
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
    >
      <div className="file-icon">{icon}</div>
      <div className="file-name" onClick={onOpen}>
        {file.name}
        {['video', 'text', 'audio'].includes(file.type) ? (
          <small style={{ display: 'block', fontWeight: 500, opacity: 0.65 }}>
            {file.cinema_public ? 'Public : lien partageable' : 'Privé : utilisateurs autorisés'}
          </small>
        ) : null}
      </div>
      <div className="file-actions">
        <Button variant="secondary" size="sm" onClick={onOpenMenu}>
          <MoreVertical size={14} />
        </Button>
        {menuOpen ? (
          <div className="menu-dropdown" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="menu-item-btn" onClick={onOpen}>
              Ouvrir / modifier
            </button>
            {file.type === 'video' ? (
              <button type="button" className="menu-item-btn" onClick={onEdit}>
                <Film size={14} /> Éditer vidéo et sous-titres
              </button>
            ) : null}
            <button type="button" className="menu-item-btn" onClick={onCinema}>
              <Film size={14} /> Visibilité / partage
            </button>
            {file.type === 'video' && file.name.toLowerCase().endsWith('.mp4') ? (
              <button
                type="button"
                className="menu-item-btn"
                onClick={onCompress}
                disabled={compressionBusy}
              >
                <Minimize2 size={14} />
                {compressionBusy ? 'Compression en cours…' : 'Compresser et remplacer'}
              </button>
            ) : null}
            <button type="button" className="menu-item-btn" onClick={onRename}>
              <Pencil size={14} /> Renommer
            </button>
            <button type="button" className="menu-item-btn" onClick={onDuplicate}>
              <Copy size={14} /> Dupliquer
            </button>
            <button type="button" className="menu-item-btn" onClick={onDownload}>
              <Download size={14} /> Télécharger
            </button>
            <button type="button" className="menu-item-btn" onClick={onDelete}>
              <Trash2 size={14} /> Supprimer
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
