import { TokenGetter, validateTokenGetter } from "../authorization";
import { ApiURL, ApiVersion } from "./constants";
import axios, { AxiosError, AxiosRequestConfig, AxiosResponse } from "axios";
import { v4 } from "uuid";

type apiType = "agent" | "customer" | "configuration";
type pushCallback = (payload: any) => void;

function isAxiosError<T = unknown>(e: unknown): e is AxiosError<T> {
  return typeof e === "object" && null !== e && "isAxiosError" in e;
}

export class WebAPI {
  APIURL: string;
  version: string;
  author_id?: string;
  private readonly actionsMethodGet = ["get_dynamic_configuration", "get_configuration", "get_localization"];

  constructor(
    protected readonly clientID: string,
    protected readonly tokenGetter: TokenGetter,
    protected readonly type: apiType,
    options?: WebAPIOptions,
  ) {
    this.APIURL = options?.apiUrl || ApiURL;
    this.version = ApiVersion;

    validateTokenGetter(tokenGetter);
  }

  async send<T = unknown>(name: string, req: any): Promise<T> {
    return this.unwrap<T>(this.call(name, req || {}));
  }

  protected async sendFile<T = unknown>(data: unknown, config?: AxiosRequestConfig): Promise<T> {
    return this.unwrap<T>(axios.post(this.actionURL("upload_file"), data, config));
  }

  private async unwrap<T>(request: Promise<AxiosResponse<T>>): Promise<T> {
    try {
      return (await request).data;
    } catch (e) {
      throw isAxiosError<Partial<ResponseError>>(e) ? e.response?.data?.error ?? e : e;
    }
  }

  private actionURL(action: string): string {
    return `https://${this.APIURL}/v${this.version}/${this.type}/action/${action}`;
  }

  private async call(action: string, payload: any): Promise<any> {
    const url = this.actionURL(action);
    const { accessToken, organizationID, region, tokenType } = this.tokenGetter();
    const method = this.actionsMethodGet.indexOf(action) >= 0 ? "GET" : "POST";

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `${tokenType} ${accessToken}`,
      "X-Region": region,
    };
    if (typeof window === "undefined") {
      headers["User-Agent"] = `JS SDK Application ${this.clientID}`;
    }
    if (this.author_id) {
      headers["X-Author-Id"] = this.author_id;
    }

    let params = method === "GET" ? payload : {};
    if (this.type === "customer") {
      params = { ...params, organization_id: organizationID };
    }

    return axios({
      method,
      url,
      data: payload,
      params,
      headers,
    });
  }

  setAuthorId(author_id?: string) {
    this.author_id = author_id;
  }
}

export class RTMAPI {
  APIURL: string;
  version: string;
  type: apiType;
  socket?: any;
  heartbeatInterval?: number;
  requestsQueue: any = {};
  subscribedPushes: Map<string, pushCallback> = new Map<string, pushCallback>();
  author_id?: string;

  constructor(
    protected readonly webSocketClass: any,
    protected readonly tokenGetter: TokenGetter,
    type: apiType,
    options?: RTMAPIOptions,
  ) {
    this.APIURL = options?.apiUrl || ApiURL;
    this.version = ApiVersion;
    this.type = type;

    validateTokenGetter(tokenGetter);
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { organizationID, region } = this.tokenGetter();
      const qs = new URLSearchParams({});
      qs.append("region", region);
      qs.append("organization_id", organizationID);

      const wsURL = `wss://${this.APIURL}/v${this.version}/${this.type}/rtm/ws?` + qs.toString();

      this.socket = new this.webSocketClass(wsURL);
      this.socket.onopen = () => {
        this.heartbeatInterval = setInterval(
          () => this.send("ping", undefined).catch(() => clearInterval(this.heartbeatInterval)),
          10000,
        );
        resolve();
      };

      this.socket.onmessage = (msg: any) => {
        let parsedMessage;
        try {
          parsedMessage = JSON.parse(msg.data.toString());
        } catch (e) {
          return;
        }
        const { request_id, action, success, type, payload } = parsedMessage;
        switch (type) {
          case "response": {
            return this.handleResponse(request_id, success, payload);
          }
          case "push": {
            return this.handlePush(action, payload);
          }
        }
      };

      this.socket.onerror = reject;
    });
  }

  private handleResponse(request_id: string, success: boolean, payload: any) {
    const enqueuedRequest = this.requestsQueue[request_id];
    if (enqueuedRequest) {
      success ? enqueuedRequest.resolve(payload) : enqueuedRequest.reject(payload);
      delete this.requestsQueue[request_id];
    }
  }

  private handlePush(type: string, payload: any) {
    const callback = this.subscribedPushes.get(type);
    if (typeof callback === "function") {
      callback(payload);
    }
  }

  send(action: string, payload: any): Promise<any> {
    if (this.socket?.readyState !== 1) {
      return Promise.reject(new Error("Socket not connected"));
    }
    const request_id = v4();
    const req: RTMRequest = {
      request_id,
      action,
      payload,
    };
    if (this.author_id) {
      req.author_id = this.author_id;
    }

    return new Promise((resolve, reject) => {
      this.socket?.send(JSON.stringify(req));
      this.requestsQueue[request_id] = { resolve, reject };
    });
  }

  subscribePush<P>(push: string, callback: (payload: P) => void): void {
    if (this.subscribedPushes.has(push)) {
      throw new Error("Push already subscribed");
    }
    if (typeof callback !== "function") {
      throw new Error("Push callback must be a function");
    }
    this.subscribedPushes.set(push, callback);
  }

  unsubscribePush(push: string): void {
    this.subscribedPushes.delete(push);
  }

  setAuthorId(author_id?: string) {
    this.author_id = author_id;
  }
}

interface WebAPIOptions {
  apiUrl?: string;
}

interface RTMAPIOptions {
  apiUrl?: string;
}

interface RTMRequest {
  action: string;
  payload: any;
  author_id?: string;
  request_id?: string;
  version?: string;
}

interface ResponseError {
  error: APIError;
}

interface APIError<P = unknown> {
  type: string;
  message: string;
  data?: P;
}
