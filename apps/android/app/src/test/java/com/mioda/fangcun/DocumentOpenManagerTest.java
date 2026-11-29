package com.mioda.fangcun;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public final class DocumentOpenManagerTest {
    @Test
    public void acceptsOnlySameOriginOpaqueArtifactAndThreadMediaUrls() {
        String gateway = "https://relay.example/";
        assertTrue(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/01a-test-artifact"));
        assertTrue(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/threads/thread-1/media/document-1/"));
        assertTrue(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/01a-test-artifact"
                        + "?filename=%E5%AF%BC%E6%BC%94%E9%98%90%E8%BF%B0.docx&disposition=inline"));
        assertTrue(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/01a-test-artifact"
                        + "?disposition=attachment&filename=report.pdf"));

        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://evil.example/api/v1/artifacts/01a-test-artifact"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/downloads/report.docx"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/id/extra"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/id?filename=report.docx&"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/id?filename=report.docx&filename=other.docx"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/id?filename=report.docx&disposition=download"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://relay.example/api/v1/artifacts/id?filename=report.docx&next=1"));
        assertFalse(DocumentOpenManager.isAllowedGatewayDocumentUrl(gateway,
                "https://user@relay.example/api/v1/artifacts/id"));
    }

    @Test
    public void mapsSupportedOfficeAndOpenDocumentExtensionsToExactMimeTypes() {
        assertEquals("application/msword", DocumentOpenManager.mimeTypeForFileName("draft.doc"));
        assertEquals("application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                DocumentOpenManager.mimeTypeForFileName("提案.DOCX"));
        assertEquals("application/vnd.ms-excel", DocumentOpenManager.mimeTypeForFileName("budget.xls"));
        assertEquals("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                DocumentOpenManager.mimeTypeForFileName("budget.xlsx"));
        assertEquals("application/vnd.ms-powerpoint", DocumentOpenManager.mimeTypeForFileName("deck.ppt"));
        assertEquals("application/vnd.openxmlformats-officedocument.presentationml.presentation",
                DocumentOpenManager.mimeTypeForFileName("deck.pptx"));
        assertEquals("application/vnd.oasis.opendocument.text",
                DocumentOpenManager.mimeTypeForFileName("notes.odt"));
        assertEquals("application/vnd.oasis.opendocument.spreadsheet",
                DocumentOpenManager.mimeTypeForFileName("notes.ods"));
        assertEquals("application/vnd.oasis.opendocument.presentation",
                DocumentOpenManager.mimeTypeForFileName("notes.odp"));
        assertEquals("text/rtf", DocumentOpenManager.mimeTypeForFileName("notes.rtf"));
        assertEquals("application/pdf", DocumentOpenManager.mimeTypeForFileName("notes.pdf"));
        assertEquals("text/html", DocumentOpenManager.mimeTypeForFileName("审图.html"));
        assertEquals("text/html", DocumentOpenManager.mimeTypeForFileName("审图.HTM"));
        assertNull(DocumentOpenManager.mimeTypeForFileName("notes.txt"));
    }

    @Test
    public void rejectsPathTraversalAndMalformedDocumentNames() {
        assertTrue(DocumentOpenManager.isSafeDocumentFileName("导演阐述.docx"));
        assertFalse(DocumentOpenManager.isSafeDocumentFileName("../secret.docx"));
        assertFalse(DocumentOpenManager.isSafeDocumentFileName("folder\\secret.docx"));
        assertFalse(DocumentOpenManager.isSafeDocumentFileName(""));
        assertFalse(DocumentOpenManager.isSafeDocumentFileName(".."));
        assertNull(DocumentOpenManager.mimeTypeForFileName("report.docx.exe"));
    }
}
