const VIGGLE_API = "https://apis.viggle.ai";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

function reply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

async function sha1Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyFirebaseUser(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  const match = authorization.match(/^Bearer (.+)$/i);
  if (!match) return { ok: false, status: 401, error: "Google login required." };
  if (!env.FIREBASE_WEB_API_KEY || !env.OWNER_EMAIL) {
    return { ok: false, status: 500, error: "Firebase owner verification is not configured." };
  }
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_WEB_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken: match[1] }),
    }
  );
  const data = await response.json().catch(() => ({}));
  const user = data.users?.[0];
  if (!response.ok || !user?.email) {
    const firebaseError = data.error?.message || "UNKNOWN_AUTH_ERROR";
    return { ok: false, status: response.status === 400 ? 401 : response.status, error: "Firebase verification failed: " + firebaseError };
  }
  if (user.emailVerified !== true) {
    return { ok: false, status: 403, error: "Please verify your Google account email first." };
  }
  const isOwner = user.email.toLowerCase() === env.OWNER_EMAIL.toLowerCase();
  if (!isOwner) {
    return { ok: false, status: 403, error: "Owner access only." };
  }
  return { ok: true, isOwner, email: user.email };
}

async function cloudinaryUpload(file, resourceType, env) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const folder = "bhagraj-motion";
  const signature = await sha1Hex(`folder=${folder}&timestamp=${timestamp}${env.CLOUDINARY_API_SECRET}`);
  const body = new FormData();
  body.append("file", file, file.name || (resourceType === "image" ? "character-image" : "motion-video"));
  body.append("api_key", env.CLOUDINARY_API_KEY);
  body.append("timestamp", timestamp);
  body.append("folder", folder);
  body.append("signature", signature);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${env.CLOUDINARY_CLOUD_NAME}/${resourceType}/upload`,
    { method: "POST", body }
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.secure_url) {
    throw new Error(data.error?.message || `Cloudinary upload failed (${response.status})`);
  }
  return data.secure_url;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });

    if (request.method === "GET" && url.pathname === "/") {
      return reply({
        success: true,
        studio: "BHAGRAJ AI MOTION STUDIO",
        engine: "Viggle API",
        storage: "Cloudinary",
        status: "online",
      });
    }

    if (request.method === "GET" && url.pathname === "/api/status") {
      const auth = await verifyFirebaseUser(request, env);
      if (!auth.ok) return reply({ error: auth.error }, auth.status);
      const id = url.searchParams.get("id");
      if (!id) return reply({ success: true, message: "API is ready" });
      if (!env.VIGGLE_API_KEY) return reply({ error: "VIGGLE_API_KEY is not configured" }, 500);
      const response = await fetch(`${VIGGLE_API}/v1/videos/${encodeURIComponent(id)}`, {
        headers: { Authorization: `Bearer ${env.VIGGLE_API_KEY}` },
      });
      const data = await response.json().catch(() => ({}));
      return reply(data, response.status);
    }

    if (request.method === "POST" && url.pathname === "/api/render") {
      try {
        const auth = await verifyFirebaseUser(request, env);
        if (!auth.ok) return reply({ error: auth.error }, auth.status);
        for (const key of ["VIGGLE_API_KEY", "CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]) {
          if (!env[key]) return reply({ error: `Missing Worker secret/variable: ${key}` }, 500);
        }

        const form = await request.formData();
        const image = form.get("image");
        const motion = form.get("motion") || form.get("motion_video");
        if (!(image instanceof File) || !(motion instanceof File)) {
          return reply({ error: "Upload both image and motion video files." }, 400);
        }
        if (!image.type.startsWith("image/") || !motion.type.startsWith("video/")) {
          return reply({ error: "The first file must be an image and the second must be a video." }, 400);
        }
        const maxImage = 20 * 1024 * 1024;
        const maxVideo = 100 * 1024 * 1024;
        if (image.size > maxImage || motion.size > maxVideo) {
          return reply({ error: "File too large. Image limit: 20 MB; video limit: 100 MB." }, 413);
        }

        const [imageUrl, motionUrl] = await Promise.all([
          cloudinaryUpload(image, "image", env),
          cloudinaryUpload(motion, "video", env),
        ]);

        const viggleForm = new FormData();
        viggleForm.append("image_url", imageUrl);
        viggleForm.append("motion_video_url", motionUrl);
        const response = await fetch(`${VIGGLE_API}/v1/renders`, {
          method: "POST",
          headers: { Authorization: `Bearer ${env.VIGGLE_API_KEY}` },
          body: viggleForm,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          return reply({ error: data.error?.message || data.message || "Viggle render request failed", details: data }, response.status);
        }
        return reply({ success: true, id: data.id, status: data.status, render: data });
      } catch (error) {
        return reply({ success: false, error: error.message || "Unexpected server error" }, 500);
      }
    }

    return reply({ error: "Not found" }, 404);
  },
};
