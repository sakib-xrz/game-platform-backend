ALTER TABLE public.platform_apps ADD COLUMN IF NOT EXISTS signing_secret_previous_expires_at TIMESTAMP(3);
