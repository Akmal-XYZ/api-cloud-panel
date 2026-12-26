const express = require('express');
const cors = require('cors');
const cloudinary = require('./config');
const multer = require('multer');
const crypto = require('crypto');

const app = express();

// =====================
// MIDDLEWARE
// =====================
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Multer khusus untuk upload audio multipart/form-data.
// Kita pakai memory storage supaya langsung bisa dilempar ke Cloudinary.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB per file (sesuaikan kalau perlu)
  },
});

// =====================
// HELPER: UPLOAD PROJECT BERTAHAP (PENDING -> COMMIT / ROLLBACK)
// =====================
// Project baru dianggap "ada" hanya setelah semua file selesai diupload dan
// endpoint commit dipanggil. Selama upload berjalan, marker `folder.pending`
// membuat project tersembunyi dari panel & daftar nama terpakai.
const PENDING_FORMAT = 'pending';

function normalizeFolder(value) {
  return String(value || '').trim();
}

function cleanRawBase(publicId) {
  return String(publicId || '').replace(/\.(txt|md|pending)$/i, '');
}

function isPendingMarker(file) {
  const publicId = String((file && file.public_id) || '');
  const format = String((file && file.format) || '').toLowerCase();
  const secureUrl = String((file && file.secure_url) || '');
  return /\.pending$/i.test(publicId) || format === PENDING_FORMAT || /\.pending(\?|#|$)/i.test(secureUrl);
}

function pendingFolderOf(file) {
  const publicId = String((file && file.public_id) || '');
  if (/\.pending$/i.test(publicId)) {
    const base = publicId.slice(0, -'.pending'.length);
    const dot = base.indexOf('.');
    // Format: `folder.token.pending` (format lama tanpa token: `folder.pending`).
    return dot === -1 ? base : base.slice(0, dot);
  }
  const format = String((file && file.format) || '').toLowerCase();
  if (format === PENDING_FORMAT && publicId) return publicId;
  const secureUrl = String((file && file.secure_url) || '');
  const match = secureUrl.match(/\/([^/?#]+)\.pending(?:[?#]|$)/i);
  if (match) {
    try {
      const base = decodeURIComponent(match[1]);
      const dot = base.indexOf('.');
      return dot === -1 ? base : base.slice(0, dot);
    } catch (e) {
      return match[1];
    }
  }
  return '';
}

function pendingTokenOf(file) {
  const publicId = String((file && file.public_id) || '');
  if (!/\.pending$/i.test(publicId)) return '';
  const base = publicId.slice(0, -'.pending'.length);
  const dot = base.indexOf('.');
  return dot === -1 ? '' : base.slice(dot + 1);
}

function extractPendingFolders(rawResources) {
  const pending = new Set();
  (rawResources || []).forEach((file) => {
    if (!isPendingMarker(file)) return;
    const folder = pendingFolderOf(file);
    if (folder) pending.add(folder);
  });
  return pending;
}

async function fetchPendingFolders() {
  const rawResult = await cloudinary.search
    .expression('resource_type:raw')
    .sort_by('created_at', 'desc')
    .max_results(500)
    .execute();
  return extractPendingFolders(rawResult.resources || []);
}

async function fetchProjectResources(folder) {
  const [imageResult, videoResult, rawResult] = await Promise.all([
    cloudinary.search
      .expression('resource_type:image')
      .sort_by('created_at', 'desc')
      .max_results(500)
      .execute(),
    cloudinary.search
      .expression('resource_type:video')
      .sort_by('created_at', 'desc')
      .max_results(500)
      .execute(),
    cloudinary.search
      .expression('resource_type:raw')
      .sort_by('created_at', 'desc')
      .max_results(500)
      .execute(),
  ]);

  const images = [];
  const videos = [];
  const raws = [];
  const targets = [];
  const seen = new Set();

  const addTarget = (publicId, resourceType) => {
    if (!publicId) return;
    const key = `${resourceType}:${publicId}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ public_id: publicId, resource_type: resourceType });
  };

  (imageResult.resources || []).forEach((file) => {
    const publicId = String(file.public_id || '');
    if (publicId.split('-')[0] !== folder) return;
    images.push(publicId);
    addTarget(publicId, 'image');
  });

  (videoResult.resources || []).forEach((file) => {
    const publicId = String(file.public_id || '');
    if (publicId.split('-')[0] !== folder) return;
    videos.push(publicId);
    addTarget(publicId, 'video');
  });

  (rawResult.resources || []).forEach((file) => {
    const publicId = String(file.public_id || '');
    if (
      publicId === folder ||
      cleanRawBase(publicId) === folder ||
      (isPendingMarker(file) && pendingFolderOf(file) === folder)
    ) {
      raws.push({ public_id: publicId, file });
      addTarget(publicId, 'raw');
    }
  });

  const markerEntry = raws.find(
    (item) => isPendingMarker(item.file) && pendingFolderOf(item.file) === folder
  ) || null;

  return { images, videos, raws, targets, marker: markerEntry };
}

async function destroyTargets(targets) {
  const deleted = [];
  const failed = [];

  for (const target of targets) {
    try {
      const result = await cloudinary.uploader.destroy(target.public_id, {
        resource_type: target.resource_type,
        invalidate: true,
      });

      if (result && (result.result === 'ok' || result.result === 'not found')) {
        deleted.push(target);
      } else {
        failed.push({ ...target, result: result && result.result });
      }
    } catch (err) {
      failed.push({
        ...target,
        error: err && err.message ? err.message : 'gagal',
      });
    }
  }

  return { deleted, failed };
}

function uploadPendingMarker(folder, token) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'raw',
        // => public_id: `folder.token.pending`
        public_id: `${folder}.${token}`,
        format: PENDING_FORMAT,
        overwrite: true,
      },
      (err, result) => {
        if (err) return reject(err);
        resolve(result);
      }
    );

    stream.end(
      Buffer.from(
        JSON.stringify({
          folder,
          token,
          startedAt: new Date().toISOString(),
        }),
        'utf8'
      )
    );
  });
}

// =====================
// ROOT
// =====================
app.get('/', (req, res) => {
  res.send("API jalan 🔥");
});

// =====================
// GET IMAGES (GROUPING)
// =====================
app.get('/api/images', async (req, res) => {
  try {
    const [result, pendingFolders] = await Promise.all([
      cloudinary.search
        .expression('resource_type:image')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      fetchPendingFolders(),
    ]);

    const grouped = {};

    result.resources.forEach(file => {
      const base = file.public_id.split('-')[0];
      if (pendingFolders.has(base)) return;

      if (!grouped[base]) grouped[base] = [];

      grouped[base].push({
        url: file.secure_url,
        name: file.public_id,
        created_at: file.created_at || null
      });
    });

    res.json({
      success: true,
      data: grouped
    });

  } catch (err) {
    console.error("GET ERROR:", err);
    res.status(500).json({
      success: false,
      error: "Gagal ambil gambar"
    });
  }
});

// =====================
// DELETE IMAGE
// =====================
app.delete('/api/delete', async (req, res) => {
  try {
    const { public_id, resource_type } = req.body || {};

    if (!public_id) {
      return res.status(400).json({
        success: false,
        error: "public_id wajib"
      });
    }

    const options = {};
    if (resource_type) options.resource_type = String(resource_type);

    const result = await cloudinary.uploader.destroy(public_id, options);

    res.json({
      success: true,
      result
    });

  } catch (err) {
    console.error("DELETE ERROR:", err);
    res.status(500).json({
      success: false,
      error: "Gagal delete"
    });
  }
});

// =====================
// POST UPLOAD AUDIO (MP3)
// =====================
// Tujuan: kalau upload dari panel gambar `halo-1.jpg` (CURRENT.name = "halo-1"),
// maka audio akan ditulis ke Cloudinary sebagai `halo-1.mp3` (public_id: "halo-1").
app.post('/api/upload-audio', upload.single('audio'), async (req, res) => {
  try {
    const { public_id } = req.body;
    const file = req.file;

    if (!public_id) {
      return res.status(400).json({ success: false, error: 'public_id wajib' });
    }

    if (!file) {
      return res.status(400).json({ success: false, error: 'file audio wajib' });
    }

    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'video', // untuk audio mp3
        public_id: String(public_id),
        overwrite: true,
        format: 'mp3', // biar outputnya sesuai requirement: *.mp3
      },
      (err, result) => {
        if (err) {
          console.error('UPLOAD AUDIO ERROR:', err);
          return res.status(500).json({ success: false, error: 'Gagal upload audio' });
        }

        return res.json({
          success: true,
          result: {
            public_id: result.public_id,
            secure_url: result.secure_url,
          },
        });
      }
    );

    stream.end(file.buffer);
  } catch (err) {
    console.error('UPLOAD AUDIO ROUTE ERROR:', err);
    res.status(500).json({ success: false, error: 'Gagal upload audio' });
  }
});

// =====================
// GET AUDIOS (GROUPING)
// =====================
// Tujuan: supaya web bisa ngeview audio yang sudah ada
// tanpa harus buka Cloudinary lagi.
app.get('/api/audios', async (req, res) => {
  try {
    const [result, pendingFolders] = await Promise.all([
      cloudinary.search
        .expression('resource_type:video')
        .sort_by('created_at', 'desc')
        .max_results(300)
        .execute(),
      fetchPendingFolders(),
    ]);

    const grouped = {};

    result.resources.forEach(file => {
      const publicId = String(file.public_id);

      // Filter MP3 secara robust (karena kadang `format` tidak selalu ada).
      const format = (file.format || '').toLowerCase();
      const secureUrl = String(file.secure_url || '');
      const isMp3 = format === 'mp3' || /\.mp3(\?|#|$)/i.test(secureUrl);
      if (!isMp3) return;
      if (pendingFolders.has(publicId)) return;

      // Kita cuma butuh 1 audio per folder (public_id audio = folder).
      // Karena sort_by(created_at desc), entri pertama yang masuk = yang terbaru.
      if (!grouped[publicId]) {
        grouped[publicId] = {
          url: file.secure_url,
          public_id: file.public_id,
        };
      }
    });

    res.json({
      success: true,
      data: grouped,
    });
  } catch (err) {
    console.error('GET AUDIOS ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal ambil audio',
    });
  }
});

// =====================
// GET VIDEOS (GROUPING, EXCLUDE MP3 AUDIO)
// =====================
app.get('/api/videos', async (req, res) => {
  try {
    const [result, pendingFolders] = await Promise.all([
      cloudinary.search
        .expression('resource_type:video')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      fetchPendingFolders(),
    ]);

    const grouped = {};

    result.resources.forEach(file => {
      const publicId = String(file.public_id || '');
      const format = String(file.format || '').toLowerCase();
      const secureUrl = String(file.secure_url || '');
      const isMp3 = format === 'mp3' || /\.mp3(\?|#|$)/i.test(secureUrl);
      if (!publicId || isMp3) return;

      const base = publicId.split('-')[0];
      if (pendingFolders.has(base)) return;
      if (!grouped[base]) grouped[base] = [];

      grouped[base].push({
        url: secureUrl,
        name: publicId,
        created_at: file.created_at || null,
        format,
        bytes: file.bytes || 0
      });
    });

    res.json({
      success: true,
      data: grouped
    });
  } catch (err) {
    console.error('GET VIDEOS ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal ambil video'
    });
  }
});

// =====================
// GET PROJECTS (SEMUA NAMA FOLDER DI CLOUDINARY)
// =====================
app.get('/api/projects', async (req, res) => {
  try {
    const [imageResult, videoResult, rawResult] = await Promise.all([
      cloudinary.search
        .expression('resource_type:image')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      cloudinary.search
        .expression('resource_type:video')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      cloudinary.search
        .expression('resource_type:raw')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
    ]);

    const names = new Set();
    const pendingFolders = extractPendingFolders(rawResult.resources || []);

    (imageResult.resources || []).forEach((file) => {
      const base = String(file.public_id || '').split('-')[0];
      if (base && !pendingFolders.has(base)) names.add(base);
    });

    (videoResult.resources || []).forEach((file) => {
      const publicId = String(file.public_id || '');
      const base = publicId.split('-')[0];
      if (base && !pendingFolders.has(base)) names.add(base);
    });

    (rawResult.resources || []).forEach((file) => {
      if (isPendingMarker(file)) return;
      const publicId = String(file.public_id || '').replace(/\.(txt|md)$/i, '');
      if (publicId && !pendingFolders.has(publicId)) names.add(publicId);
    });

    res.json({
      success: true,
      data: Array.from(names).sort(),
    });
  } catch (err) {
    console.error('GET PROJECTS ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal ambil project',
    });
  }
});

// =====================
// MULAI UPLOAD PROJECT (marker pending, project disembunyikan)
// =====================
app.post('/api/projects/begin', async (req, res) => {
  try {
    const folder = normalizeFolder(req.body && req.body.folder);

    if (!/^[a-z0-9_]{1,64}$/.test(folder)) {
      return res.status(400).json({
        success: false,
        error: 'Nama project tidak valid',
      });
    }

    const project = await fetchProjectResources(folder);
    const markerTarget = project.marker
      ? { public_id: project.marker.public_id, resource_type: 'raw' }
      : null;

    // Ada resource tapi tanpa marker pending => project lama yang sudah lengkap.
    if (!markerTarget && project.targets.length > 0) {
      return res.status(409).json({
        success: false,
        code: 'PROJECT_NAME_USED',
        error: 'Nama project ini telah digunakan',
      });
    }

    // Marker pending sudah ada => sisa upload gagal sebelumnya. Bersihkan dulu
    // supaya file lama tidak ikut terbawa ke project baru.
    if (project.targets.length > 0) {
      const fileTargets = project.targets.filter(
        (t) => !(markerTarget && t.resource_type === 'raw' && t.public_id === markerTarget.public_id)
      );

      if (fileTargets.length > 0) {
        const delFiles = await destroyTargets(fileTargets);
        if (delFiles.failed.length > 0) {
          return res.status(500).json({
            success: false,
            error: 'Gagal membersihkan sisa upload sebelumnya. Coba lagi.',
            failed: delFiles.failed,
          });
        }
      }

      if (markerTarget) {
        const delMarker = await destroyTargets([markerTarget]);
        if (delMarker.failed.length > 0) {
          return res.status(500).json({
            success: false,
            error: 'Gagal mereset sesi upload sebelumnya. Coba lagi.',
            failed: delMarker.failed,
          });
        }
      }
    }

    const token = crypto.randomUUID();
    const marker = await uploadPendingMarker(folder, token);

    return res.json({
      success: true,
      folder,
      token,
      markerPublicId: marker && marker.public_id,
    });
  } catch (err) {
    console.error('BEGIN PROJECT ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal memulai upload project',
    });
  }
});

// =====================
// COMMIT PROJECT (hanya lolos kalau semua file lengkap)
// =====================
app.post('/api/projects/commit', async (req, res) => {
  try {
    const folder = normalizeFolder(req.body && req.body.folder);
    const token = String((req.body && req.body.token) || '');
    const expectedRaw = req.body && req.body.expectedPublicIds;

    if (!folder || !token) {
      return res.status(400).json({
        success: false,
        error: 'folder dan token wajib',
      });
    }

    if (!Array.isArray(expectedRaw) || expectedRaw.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'expectedPublicIds wajib diisi',
      });
    }

    const expected = expectedRaw.map((id) => String(id));
    const project = await fetchProjectResources(folder);
    const markerTarget = project.marker
      ? { public_id: project.marker.public_id, resource_type: 'raw' }
      : null;

    const existingIds = new Set([...project.images, ...project.videos]);
    const missing = expected.filter((id) => !existingIds.has(id));

    if (markerTarget) {
      const markerToken = pendingTokenOf(project.marker.file);

      if (!markerToken || markerToken !== token) {
        return res.status(409).json({
          success: false,
          code: 'UPLOAD_SESSION_MISMATCH',
          error: 'Sesi upload sudah tidak aktif atau diganti.',
        });
      }

      if (missing.length > 0) {
        return res.status(409).json({
          success: false,
          code: 'UPLOAD_INCOMPLETE',
          error: 'Upload belum lengkap; project tidak disimpan.',
          missing,
        });
      }

      const delMarker = await destroyTargets([markerTarget]);
      if (delMarker.failed.length > 0) {
        return res.status(500).json({
          success: false,
          error: 'Gagal finalisasi project',
          failed: delMarker.failed,
        });
      }

      return res.json({
        success: true,
        committed: true,
        total: expected.length,
      });
    }

    // Marker sudah hilang. Kalau semua file lengkap ada, anggap sudah commit
    // (aman untuk retry request commit yang responsnya terputus).
    if (missing.length === 0 && existingIds.size > 0) {
      return res.json({
        success: true,
        committed: true,
        alreadyCommitted: true,
        total: expected.length,
      });
    }

    return res.status(409).json({
      success: false,
      code: 'UPLOAD_SESSION_NOT_FOUND',
      error: 'Sesi upload tidak ditemukan.',
    });
  } catch (err) {
    console.error('COMMIT PROJECT ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal menyimpan project',
    });
  }
});

// =====================
// ROLLBACK PROJECT (hapus semua file upload yang gagal/batal)
// =====================
app.post('/api/projects/rollback', async (req, res) => {
  try {
    const folder = normalizeFolder(req.body && req.body.folder);
    const token = String((req.body && req.body.token) || '');

    if (!folder || !token) {
      return res.status(400).json({
        success: false,
        error: 'folder dan token wajib',
      });
    }

    const project = await fetchProjectResources(folder);
    const markerTarget = project.marker
      ? { public_id: project.marker.public_id, resource_type: 'raw' }
      : null;

    // Tidak ada marker => sudah pernah di-rollback atau sudah commit sukses.
    if (!markerTarget) {
      return res.json({
        success: true,
        rolledBack: false,
        skipped: true,
        deleted: 0,
        message: 'Tidak ada sesi upload aktif untuk dibersihkan.',
      });
    }

    const markerToken = pendingTokenOf(project.marker.file);
    if (!markerToken || markerToken !== token) {
      return res.status(409).json({
        success: false,
        code: 'UPLOAD_SESSION_MISMATCH',
        error: 'Sesi upload sudah diganti oleh upload lain.',
      });
    }

    const fileTargets = project.targets.filter(
      (t) => !(t.resource_type === 'raw' && t.public_id === markerTarget.public_id)
    );

    const delFiles = await destroyTargets(fileTargets);
    if (delFiles.failed.length > 0) {
      // Marker sengaja belum dihapus supaya sisa file tetap tersembunyi.
      return res.status(500).json({
        success: false,
        error: 'Gagal menghapus sebagian file upload',
        deleted: delFiles.deleted.length,
        failed: delFiles.failed,
      });
    }

    const delMarker = await destroyTargets([markerTarget]);
    if (delMarker.failed.length > 0) {
      return res.status(500).json({
        success: false,
        error: 'Gagal menutup sesi upload',
        failed: delMarker.failed,
      });
    }

    return res.json({
      success: true,
      rolledBack: true,
      deleted: delFiles.deleted.length,
      total: fileTargets.length,
    });
  } catch (err) {
    console.error('ROLLBACK PROJECT ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal membersihkan upload yang gagal',
    });
  }
});

// =====================
// DELETE PROJECT (SEMUA RESOURCE FOLDER DI CLOUDINARY)
// =====================
app.delete('/api/delete-project', async (req, res) => {
  try {
    const folder = String((req.body && req.body.folder) || '').trim();

    if (!folder) {
      return res.status(400).json({
        success: false,
        error: 'folder wajib',
      });
    }

    const [imageResult, videoResult, rawResult] = await Promise.all([
      cloudinary.search
        .expression('resource_type:image')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      cloudinary.search
        .expression('resource_type:video')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
      cloudinary.search
        .expression('resource_type:raw')
        .sort_by('created_at', 'desc')
        .max_results(500)
        .execute(),
    ]);

    const targets = [];
    const seen = new Set();

    const addTarget = (publicId, resourceType) => {
      if (!publicId) return;
      const key = `${resourceType}:${publicId}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push({ public_id: publicId, resource_type: resourceType });
    };

    (imageResult.resources || []).forEach((file) => {
      const publicId = String(file.public_id || '');
      if (publicId.split('-')[0] === folder) addTarget(publicId, 'image');
    });

    (videoResult.resources || []).forEach((file) => {
      const publicId = String(file.public_id || '');
      if (publicId.split('-')[0] === folder) addTarget(publicId, 'video');
    });

    (rawResult.resources || []).forEach((file) => {
      const publicId = String(file.public_id || '');
      const base = publicId.replace(/\.(txt|md|pending)$/i, '');
      if (
        publicId === folder ||
        base === folder ||
        (isPendingMarker(file) && pendingFolderOf(file) === folder)
      ) {
        addTarget(publicId, 'raw');
      }
    });

    if (!targets.length) {
      return res.json({
        success: true,
        deleted: 0,
        failed: [],
        total: 0,
        message: 'Tidak ada resource di Cloudinary untuk project ini.',
      });
    }

    const deleted = [];
    const failed = [];

    for (const target of targets) {
      try {
        const result = await cloudinary.uploader.destroy(target.public_id, {
          resource_type: target.resource_type,
          invalidate: true,
        });

        if (result && (result.result === 'ok' || result.result === 'not found')) {
          deleted.push(target);
        } else {
          failed.push({ ...target, result: result && result.result });
        }
      } catch (err) {
        failed.push({
          ...target,
          error: err && err.message ? err.message : 'gagal',
        });
      }
    }

    return res.json({
      success: failed.length === 0,
      deleted: deleted.length,
      failed,
      total: targets.length,
    });
  } catch (err) {
    console.error('DELETE PROJECT ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal hapus project',
    });
  }
});

// =====================
// DELETE AUDIO (MP3)
// =====================
app.delete('/api/delete-audio', async (req, res) => {
  try {
    const { public_id } = req.body;

    if (!public_id) {
      return res.status(400).json({
        success: false,
        error: 'public_id wajib',
      });
    }

    const result = await cloudinary.uploader.destroy(String(public_id), {
      resource_type: 'video',
    });

    res.json({
      success: true,
      result,
    });
  } catch (err) {
    console.error('DELETE AUDIO ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal delete audio',
    });
  }
});

// =====================
// UPLOAD NARRATION (TXT)
// =====================
app.post('/api/upload-narration', async (req, res) => {
  try {
    const { public_id, text } = req.body || {};

    if (!public_id) {
      return res.status(400).json({ success: false, error: 'public_id wajib' });
    }

    if (typeof text !== 'string') {
      return res.status(400).json({ success: false, error: 'text wajib (string)' });
    }

    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'raw',
        public_id: String(public_id), // => public_id.txt
        overwrite: true,
        format: 'txt',
      },
      (err, result) => {
        if (err) {
          console.error('UPLOAD NARRATION ERROR:', err);
          return res.status(500).json({ success: false, error: 'Gagal upload narasi' });
        }

        res.json({
          success: true,
          result: {
            public_id: result.public_id,
            secure_url: result.secure_url,
          },
        });
      }
    );

    stream.end(Buffer.from(text, 'utf8'));
  } catch (err) {
    console.error('UPLOAD NARRATION ROUTE ERROR:', err);
    res.status(500).json({ success: false, error: 'Gagal upload narasi' });
  }
});

// =====================
// GET NARRATIONS (TXT)
// =====================
app.get('/api/narrations', async (req, res) => {
  try {
    const result = await cloudinary.search
      .expression('resource_type:raw')
      .sort_by('created_at', 'desc')
      .max_results(300)
      .execute();

    // map: public_id (folder) => { text, url }
    const grouped = {};
    const pendingFolders = extractPendingFolders(result.resources || []);

    for (const file of result.resources) {
      const publicId = String(file.public_id);
      if (!publicId) continue;
      if (isPendingMarker(file)) continue;

      // Ambil yang txt aja. `format` kadang tidak ada, jadi pakai fallback regex dari secure_url.
      const format = (file.format || '').toLowerCase();
      const secureUrl = String(file.secure_url || '');
      const isTxt = format === 'txt' || /\.txt(\?|#|$)/i.test(secureUrl);
      if (!isTxt) continue;

      // public_id raw ikut menyimpan ekstensi (folder.txt), jadi key folder harus dibersihkan.
      const key = publicId.replace(/\.(txt|md)$/i, '');
      if (pendingFolders.has(key)) continue;

      // Karena sorted desc, entri pertama = yang terbaru.
      if (grouped[key]) continue;

      let text = '';
      try {
        // Download raw text dari secure_url biar klient gak kena CORS.
        const r = await fetch(secureUrl);
        text = await r.text();
      } catch (e) {
        // Kalau gagal download, tetap kirim url-nya.
        text = '';
      }

      grouped[key] = {
        text,
        url: secureUrl,
      };
    }

    res.json({
      success: true,
      data: grouped,
    });
  } catch (err) {
    console.error('GET NARRATIONS ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal ambil narasi',
    });
  }
});

// =====================
// UPLOAD CAPTION (MD)
// =====================
app.post('/api/upload-caption', async (req, res) => {
  try {
    const { public_id, text } = req.body || {};

    if (!public_id) {
      return res.status(400).json({ success: false, error: 'public_id wajib' });
    }

    if (typeof text !== 'string') {
      return res.status(400).json({ success: false, error: 'text wajib (string)' });
    }

    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'raw',
        public_id: String(public_id), // => public_id.md
        overwrite: true,
        format: 'md',
      },
      (err, result) => {
        if (err) {
          console.error('UPLOAD CAPTION ERROR:', err);
          return res.status(500).json({ success: false, error: 'Gagal upload caption' });
        }

        res.json({
          success: true,
          result: {
            public_id: result.public_id,
            secure_url: result.secure_url,
          },
        });
      }
    );

    stream.end(Buffer.from(text, 'utf8'));
  } catch (err) {
    console.error('UPLOAD CAPTION ROUTE ERROR:', err);
    res.status(500).json({ success: false, error: 'Gagal upload caption' });
  }
});

// =====================
// GET CAPTIONS (MD)
// =====================
app.get('/api/captions', async (req, res) => {
  try {
    const result = await cloudinary.search
      .expression('resource_type:raw')
      .sort_by('created_at', 'desc')
      .max_results(300)
      .execute();

    // map: public_id (folder) => { text, url }
    const grouped = {};
    const pendingFolders = extractPendingFolders(result.resources || []);

    for (const file of result.resources) {
      const publicId = String(file.public_id);
      if (!publicId) continue;
      if (isPendingMarker(file)) continue;

      // Ambil yang md aja. `format` kadang tidak ada, jadi pakai fallback regex dari secure_url.
      const format = (file.format || '').toLowerCase();
      const secureUrl = String(file.secure_url || '');
      const isMd = format === 'md' || /\.md(\?|#|$)/i.test(secureUrl);
      if (!isMd) continue;

      // public_id raw ikut menyimpan ekstensi (folder.md), jadi key folder harus dibersihkan.
      const key = publicId.replace(/\.(txt|md)$/i, '');
      if (pendingFolders.has(key)) continue;

      // Karena sorted desc, entri pertama = yang terbaru.
      if (grouped[key]) continue;

      let text = '';
      try {
        const r = await fetch(secureUrl);
        text = await r.text();
      } catch (e) {
        text = '';
      }

      grouped[key] = {
        text,
        url: secureUrl,
      };
    }

    res.json({
      success: true,
      data: grouped,
    });
  } catch (err) {
    console.error('GET CAPTIONS ERROR:', err);
    res.status(500).json({
      success: false,
      error: 'Gagal ambil caption',
    });
  }
});

// =====================
// SERVER
// =====================
const PORT = 3000;

app.use(express.static(__dirname));

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server jalan di http://localhost:${PORT}`);
  });
}

module.exports = app;