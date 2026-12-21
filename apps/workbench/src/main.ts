/// <reference types="vite/client" />
import "effect/ui/html/HtmlHead";
import "./style.css";
import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { App } from "@wb/app";
import { ControlPlaneClientLive } from "@wb/lib/api-client";
import { WorkbenchServicesLayer } from "@wb/queries";
import { WorkbenchRoute } from "@wb/routes";

const rootElement = document.getElementById("root");

if (rootElement) {
  const ServicesLive = WorkbenchServicesLayer.pipe(Layer.provide(ControlPlaneClientLive));
  const AppLayer = BrowserHost.mount(App, Router.props(WorkbenchRoute), rootElement).pipe(
    Layer.provide(BrowserRouter.layer({ routes: WorkbenchRoute })),
    Layer.provide(ServicesLive),
  );
  Effect.runFork(Layer.launch(AppLayer));
}
