package com.mioda.fangcun;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public final class MediaSaveManagerTest {
    @Test
    public void acceptsOnlySameOriginDownloadEndpointsWithoutUserInfoOrFragments() {
        String gateway = "https://relay.example/";
        assertTrue(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/api/v1/artifacts/01a-item?filename=video.mp4&disposition=attachment"));
        assertTrue(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/api/v1/threads/ag-123/media/img-1?filename=%E5%9B%BE%E7%89%87.png"));
        assertTrue(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/downloads/Fangcun-Android-v1.6.9-debug.apk"));

        assertFalse(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://evil.example/api/v1/artifacts/01a-item"));
        assertFalse(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/threads/thread-1"));
        assertFalse(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/api/v1/threads/t/media/m/preview"));
        assertFalse(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://user@relay.example/api/v1/artifacts/01a-item"));
        assertFalse(MediaSaveManager.isAllowedGatewaySaveUrl(gateway,
                "https://relay.example/api/v1/artifacts/01a-item#frag"));
    }

    @Test
    public void sanitizesPathTraversalAndPreservesChineseFilenamesAndExtensions() {
        assertEquals("分镜图_01.png", MediaSaveManager.sanitizeFileName("../nested/分镜图_01.png"));
        assertEquals("分镜视频.mp4", MediaSaveManager.sanitizeFileName("dir\\sub\\分镜视频.mp4"));
        assertEquals("relay-file", MediaSaveManager.sanitizeFileName("..."));
        assertEquals("relay-file", MediaSaveManager.sanitizeFileName(""));
        assertEquals("relay-file", MediaSaveManager.sanitizeFileName(null));

        String longName = "a".repeat(220) + ".mp4";
        String sanitized = MediaSaveManager.sanitizeFileName(longName);
        assertEquals(200, sanitized.length());
        assertTrue(sanitized.endsWith(".mp4"));
    }

    @Test
    public void resolvesMediaAndDocumentsIntoMatchingPublicFangcunFolders() {
        MediaSaveManager.TargetSpec png = MediaSaveManager.resolveTarget("角色定稿.png", "image/png");
        assertEquals(MediaSaveManager.Category.IMAGE, png.category);
        assertEquals("DCIM/Fangcun", png.relativeDirectory());
        assertEquals("image/png", png.mimeType);

        MediaSaveManager.TargetSpec mov = MediaSaveManager.resolveTarget("镜头01.MOV", "application/octet-stream");
        assertEquals(MediaSaveManager.Category.VIDEO, mov.category);
        assertEquals("DCIM/Fangcun", mov.relativeDirectory());
        assertEquals("video/quicktime", mov.mimeType);

        MediaSaveManager.TargetSpec audio = MediaSaveManager.resolveTarget("配乐小样.flac", null);
        assertEquals(MediaSaveManager.Category.AUDIO, audio.category);
        assertEquals("Music/Fangcun", audio.relativeDirectory());
        assertEquals("audio/flac", audio.mimeType);

        MediaSaveManager.TargetSpec pdf = MediaSaveManager.resolveTarget("剧本终稿.pdf", "application/pdf");
        assertEquals(MediaSaveManager.Category.DOWNLOAD, pdf.category);
        assertEquals("Download/Fangcun", pdf.relativeDirectory());
        assertEquals("application/pdf", pdf.mimeType);

        MediaSaveManager.TargetSpec svg = MediaSaveManager.resolveTarget("图标.svg", "image/svg+xml");
        assertEquals(MediaSaveManager.Category.DOWNLOAD, svg.category);
        assertEquals("Download/Fangcun", svg.relativeDirectory());

        MediaSaveManager.TargetSpec md = MediaSaveManager.resolveTarget("分镜说明.md", null);
        assertEquals(MediaSaveManager.Category.DOWNLOAD, md.category);
        assertEquals("Download/Fangcun", md.relativeDirectory());
        assertEquals("text/plain", md.mimeType);
    }
}
