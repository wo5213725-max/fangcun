package com.mioda.fangcun;

import org.junit.Test;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertArrayEquals;

public final class CompletionMonitorServiceTest {
    @Test
    public void parsesRealGatewayEnvelopeWithoutTreatingJsonNullAsAnIdentifier() throws Exception {
        String response = "{\"data\":{\"data\":["
                + "{\"id\":\"running-thread\",\"relayActivity\":{\"activeTurnId\":\"turn-1\",\"terminalTurnId\":null,\"terminalStatus\":null}},"
                + "{\"id\":\"done-thread\",\"relayActivity\":{\"activeTurnId\":null,\"terminalTurnId\":\"turn-2\",\"terminalStatus\":\"completed\"}}"
                + "]}}";

        CompletionMonitorService.MonitorSnapshot snapshot =
                CompletionMonitorService.parseSnapshot(response);

        assertEquals("turn-1", snapshot.activeTurns.get("running-thread"));
        assertFalse(snapshot.activeTurns.containsKey("done-thread"));
        assertEquals("turn-2", snapshot.terminals.get("done-thread").turnId);
    }

    @Test
    public void reportsOnlyTheSamePreviouslyActiveTurnThatCompleted() {
        Map<String, String> previous = new HashMap<>();
        previous.put("thread-1", "turn-1");
        Map<String, CompletionMonitorService.Terminal> terminals = new HashMap<>();
        terminals.put("thread-1", new CompletionMonitorService.Terminal("turn-1", "completed"));

        List<CompletionMonitorService.Completion> completions =
                CompletionMonitorService.completionTransitions(previous,
                        new CompletionMonitorService.MonitorSnapshot(new HashMap<>(), terminals));

        assertEquals(1, completions.size());
        assertEquals("thread-1", completions.get(0).threadId);
        assertEquals("turn-1", completions.get(0).turnId);
    }

    @Test
    public void ignoresInterruptedMismatchedAndStillActiveTurns() {
        Map<String, String> previous = new HashMap<>();
        previous.put("interrupted", "turn-1");
        previous.put("mismatched", "turn-2");
        previous.put("still-active", "turn-3");
        Map<String, String> active = new HashMap<>();
        active.put("still-active", "turn-4");
        Map<String, CompletionMonitorService.Terminal> terminals = new HashMap<>();
        terminals.put("interrupted", new CompletionMonitorService.Terminal("turn-1", "interrupted"));
        terminals.put("mismatched", new CompletionMonitorService.Terminal("another-turn", "completed"));
        terminals.put("still-active", new CompletionMonitorService.Terminal("turn-3", "completed"));

        List<CompletionMonitorService.Completion> completions =
                CompletionMonitorService.completionTransitions(previous,
                        new CompletionMonitorService.MonitorSnapshot(active, terminals));

        assertTrue(completions.isEmpty());
    }

    @Test
    public void monitorOrdersEndpointsByValidatedWifiAndKeepsOneCrossOriginBaselineModel() {
        GatewayConfiguration.Values values = new GatewayConfiguration.Values(
                "http://192.168.1.2:43127/", "https://relay.example/",
                GatewayConfiguration.MODE_AUTO);
        assertArrayEquals(new String[]{"http://192.168.1.2:43127/", "https://relay.example/"},
                GatewayConfiguration.monitorOrder(values, true));
        assertArrayEquals(new String[]{"https://relay.example/", "http://192.168.1.2:43127/"},
                GatewayConfiguration.monitorOrder(values, false));
        assertArrayEquals(new String[]{"https://relay.example/"},
                GatewayConfiguration.monitorOrder(new GatewayConfiguration.Values(
                        values.lanUrl, values.publicUrl, GatewayConfiguration.MODE_PUBLIC), true));

        Map<String, String> activeOnLan = new HashMap<>();
        activeOnLan.put("thread-1", "turn-1");
        Map<String, CompletionMonitorService.Terminal> completedOnPublic = new HashMap<>();
        completedOnPublic.put("thread-1", new CompletionMonitorService.Terminal("turn-1", "completed"));
        assertEquals(1, CompletionMonitorService.completionTransitions(activeOnLan,
                new CompletionMonitorService.MonitorSnapshot(new HashMap<>(), completedOnPublic)).size());
    }

    @Test
    public void onlyReportsNewActionableChoicesForTheirCurrentActiveTurn() throws Exception {
        String response = "{\"data\":["
                + "{\"requestId\":\"desktop-async:thread-1:turn-1:async-message\",\"threadId\":\"thread-1\",\"turnId\":\"turn-1\",\"kind\":\"userInput\",\"status\":\"pending\"},"
                + "{\"requestId\":\"ask-old\",\"threadId\":\"thread-1\",\"turnId\":\"turn-old\",\"kind\":\"userInput\",\"status\":\"pending\"},"
                + "{\"requestId\":\"resolved\",\"threadId\":\"thread-1\",\"turnId\":\"turn-1\",\"kind\":\"mcpElicitation\",\"status\":\"resolved\"},"
                + "{\"requestId\":\"approval\",\"threadId\":\"thread-1\",\"turnId\":\"turn-1\",\"kind\":\"permissions\",\"status\":\"pending\"}"
                + "]}";
        Map<String, String> active = new HashMap<>();
        active.put("thread-1", "turn-1");

        List<CompletionMonitorService.ActionablePending> actionable =
                CompletionMonitorService.actionablePendingForActiveTurns(
                        new CompletionMonitorService.MonitorSnapshot(active, new HashMap<>()),
                        CompletionMonitorService.parsePending(response));

        assertEquals(1, actionable.size());
        assertEquals("desktop-async:thread-1:turn-1:async-message", actionable.get(0).requestId);
    }

    @Test
    public void rejectsControlCharactersInOpaquePendingIdentifiers() throws Exception {
        String response = "{\"data\":[{\"requestId\":\"bad\\nid\",\"threadId\":\"thread-1\",\"turnId\":\"turn-1\",\"kind\":\"userInput\",\"status\":\"pending\"}]}";
        assertTrue(CompletionMonitorService.parsePending(response).isEmpty());
    }

    @Test
    public void preservesActiveBaselineWhenTheGatewayOmitsUnknownActivity() {
        Map<String, String> previous = new HashMap<>();
        previous.put("thread-1", "turn-1");

        Map<String, String> merged = CompletionMonitorService.mergedActiveTurns(previous,
                new CompletionMonitorService.MonitorSnapshot(new HashMap<>(), new HashMap<>(),
                        new java.util.HashSet<>()));

        assertEquals("turn-1", merged.get("thread-1"));
    }

    @Test
    public void terminalObservationClearsPersistedActiveBaseline() {
        Map<String, String> previous = new HashMap<>();
        previous.put("thread-1", "turn-1");
        Map<String, CompletionMonitorService.Terminal> terminals = new HashMap<>();
        terminals.put("thread-1", new CompletionMonitorService.Terminal("turn-1", "completed"));

        Map<String, String> merged = CompletionMonitorService.mergedActiveTurns(previous,
                new CompletionMonitorService.MonitorSnapshot(new HashMap<>(), terminals));

        assertFalse(merged.containsKey("thread-1"));
    }

    @Test
    public void olderTerminalDuringUnknownActivityDoesNotDiscardTheWatchedTurn() {
        Map<String, String> previous = new HashMap<>();
        previous.put("thread-1", "turn-current");
        Map<String, CompletionMonitorService.Terminal> terminals = new HashMap<>();
        terminals.put("thread-1", new CompletionMonitorService.Terminal("turn-previous", "completed"));
        assertEquals("turn-current", CompletionMonitorService.mergedActiveTurns(previous,
                new CompletionMonitorService.MonitorSnapshot(new HashMap<>(), terminals)).get("thread-1"));
    }

    @Test
    public void parsesRealtimeSseHelloAndNotificationPayloads() {
        CompletionMonitorService.StreamHello hello = CompletionMonitorService.parseStreamHello(
                "{\"instanceId\":\"gw-1\",\"head\":42,\"reset\":true}");
        assertEquals("gw-1", hello.instanceId);
        assertEquals(42L, hello.head);
        assertTrue(hello.reset);

        CompletionMonitorService.StreamNotification ag = CompletionMonitorService.parseStreamNotification(
                "{\"seq\":43,\"instanceId\":\"gw-1\",\"id\":\"ag:completed:c1:12\",\"source\":\"antigravity\","
                        + "\"kind\":\"completed\",\"sessionId\":\"c1\",\"title\":\"反重力已完成\","
                        + "\"body\":\"「剧本梳理」已回复完毕\",\"route\":\"/antigravity/c1\"}");
        assertEquals(43L, ag.seq);
        assertEquals("antigravity", ag.source);
        assertEquals("反重力已完成", ag.title);
        assertEquals("/antigravity/c1", ag.route);

        assertEquals(null, CompletionMonitorService.parseStreamHello("{}"));
        assertEquals(null, CompletionMonitorService.parseStreamNotification("{\"id\":\"only-id\"}"));
    }

    @Test
    public void validatesNotificationRoutesStrictly() {
        assertTrue(TaskNotificationHelper.isSafeNotificationRoute("/antigravity/conv-1"));
        assertTrue(TaskNotificationHelper.isSafeNotificationRoute("/threads/thread-1"));
        assertTrue(TaskNotificationHelper.isSafeNotificationRoute("/dsh-workspace/session-1"));
        assertTrue(TaskNotificationHelper.isSafeNotificationRoute("/settings"));
        assertTrue(TaskNotificationHelper.isSafeNotificationRoute("/pending"));

        assertFalse(TaskNotificationHelper.isSafeNotificationRoute("https://evil.example/"));
        assertFalse(TaskNotificationHelper.isSafeNotificationRoute("/antigravity/../pair"));
        assertFalse(TaskNotificationHelper.isSafeNotificationRoute("/pair#pair=secret"));
        assertFalse(TaskNotificationHelper.isSafeNotificationRoute("//evil.example/antigravity"));
        assertFalse(TaskNotificationHelper.isSafeNotificationRoute("/antigravity/bad\nid"));
    }
}
