// Replace session and storage boundaries for the upload route only.
const mocks = {
  'next/server': 'export const NextResponse = Response;',
  '../../../../lib/auth': 'export const getSession = () => ({ userId: globalThis.uploadFixture.userId });',
  '../../../../lib/cloudflare': 'export const getDB = () => globalThis.uploadFixture.db;',
  '../../../../lib/cloudinary': `
    export const uploadToCloudinary = () => globalThis.uploadFixture.upload();
    export const getCloudinaryUrl = String, orgAvatarCdnUrl = String;
  `,
  '../../../../lib/cloudinaryConnections': `
    export const PLATFORM_CLOUDINARY = 'platform_cloudinary';
    export const getStorageTarget = () => ({ provider: PLATFORM_CLOUDINARY, cloudName: null });
    export const getMediaCloudinaryConfig = () => null;
  `,
};

export function resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/app/api/media/upload/route.js') && Object.hasOwn(mocks, specifier)) {
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]) };
  }
  return next(specifier, context);
}
