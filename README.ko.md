# Usage Auto Resume

**한도가 풀릴 때까지 기다리는 일은 Auto Resume에 맡기세요.**

Codex, Claude, Antigravity, OpenCode가 사용 한도로 멈추면 이 [Paseo](https://paseo.sh) 플러그인이 같은 에이전트에게 남은 작업을 이어가도록 요청합니다. 이제 “계속해” 한마디를 보내려고 한도가 풀리는 시각에 맞춰 돌아올 필요가 없습니다.

[English](README.md)

![날짜별 예약과 최근 활동을 보여 주는 Paseo의 Auto Resume 화면](assets/auto-resume.png)

*샘플 예약을 표시한 Paseo 웹 화면입니다.*

## 작동 방식

플러그인은 작업이 멈춘 대화에 재개를 예약합니다. **Auto Resume**에서 여러 제공자와 작업공간의 예약을 날짜별로 볼 수 있습니다.

- **자리를 비울 때** — 앱은 닫아도 됩니다. Paseo 데몬이 실행되는 컴퓨터가 절전 상태에 들어가지 않도록 해 주세요. 데몬이나 플러그인을 재시작해도 예약은 유지됩니다.
- **일찍 돌아왔을 때** — 직접 메시지를 보내면 대기 중인 예약이 취소됩니다. 한도가 이미 풀렸다면 **Resume now**로 바로 재개할 수도 있습니다.

예약 시각이 되면 플러그인이 메시지를 보내도 되는지 확인합니다. 에이전트가 승인이나 입력을 기다리고 있으면 예약이 취소됩니다. 에이전트를 보관해도 예약이 취소됩니다.

## 사용 조건

- **Paseo 앱과 데몬 0.18.2 이상**에서 **Settings → Plugins**를 열어 플러그인을 활성화하세요.
- 데몬이 실행되는 컴퓨터에서 제공자 CLI에 로그인하세요. Claude와 Codex는 [신뢰하는 게이트웨이](#신뢰하는-게이트웨이)를 설정해도 됩니다.
- OpenCode 에이전트는 **OpenCode 2.2.2 이상**이 필요합니다.

| 제공자 | 재개 메시지를 보내기 전에 |
| --- | --- |
| Codex | ChatGPT 구독 사용량이 남았는지 확인합니다. 워크스페이스 액세스 토큰을 쓸 때도 마찬가지입니다. |
| Claude | claude.ai 구독 사용량이 남았는지 확인합니다. [설정 토큰의 프로필 조회 권한 제한](docs/accounts.md#claude)이 확인되었거나 [Paseo에 저장한 OAuth 토큰](docs/accounts.md#accounts-added-in-paseo)이라 플러그인이 읽을 수 없는 경우에만 한도 안내를 따릅니다. 그 밖의 확인 실패 시에는 재개를 보류합니다. |
| Antigravity | 사용량을 따로 조회하지 않고 한도 안내를 따릅니다. |
| OpenCode | Go는 사용량을 확인합니다. 무료 모델은 OpenCode가 기록한 무료 사용 한도와 초기화 시각 정보를 따릅니다. |

API 과금으로 확인된 세션은 재개하지 않습니다. 서브에이전트는 상위 에이전트가 관리합니다. 지원하는 로그인 방식과 예외는 [계정 확인 안내](docs/accounts.md)를 참고하세요.

Antigravity 실행 명령을 직접 지정할 때는 `acp`를 포함하세요.

Paseo 0.16에서 시작한 Codex 대화가 남아 있다면, 다시 열 때 Codex CLI 0.121.0 이상이 필요합니다.

## 설치

자동 재개할 에이전트가 실행되는 각 컴퓨터에서 다음 명령을 실행하세요.

```bash
paseo plugin install github:babo-jeonguk/paseo-usage-auto-resume
```

사이드바에서 **Auto Resume**를 여세요. 아직 예약이 없다면 목록이 비어 있는 게 정상입니다. 평소처럼 에이전트를 사용하세요.

Paseo 0.23 이상에서 호스트를 함께 쓰는 사람은 자신이 볼 수 있는 대화의 예약을 볼 수 있습니다. 그 대화에 메시지를 보낼 수 있다면 예약을 바꾸거나 바로 재개할 수도 있습니다. 플러그인 설정은 호스트를 관리하는 사람만 바꿀 수 있습니다. 자세한 내용은 [공유 호스트](docs/behavior.md#shared-paseo-hosts)를 참고하세요.

## 예약 관리

**Waiting for account verification** 또는 **Waiting for usage verification**이 보이면 표시된 시각에 계정이나 사용량을 다시 확인합니다. 확인이 끝날 때까지 재개 메시지는 보내지 않습니다.

| 하려는 일 | Auto Resume에서 할 일 |
| --- | --- |
| 이번 재개 건너뛰기 | 예약 스위치를 끄세요. 예약 시각 전까지 다시 켤 수 있습니다. |
| 여러 예약을 한꺼번에 켜거나 끄기 | 상단 스위치를 사용하세요. 화면에 보이는 대기 중인 예약에만 적용됩니다. |
| 재개 미루기 | **+10m** 버튼을 누르거나 시각을 선택하세요. 시각을 바꾸면 꺼 둔 예약도 켜집니다. |
| 한 번만 전달할 지시 추가하기 | **Extra instructions**에 입력하세요. |
| 대화로 돌아가기 | 예약이나 **Recent activity**에 화살표가 있으면 누르세요. 사이드바 필터는 그대로 유지되므로 대화가 열려도 사이드바 목록에는 보이지 않을 수 있습니다. |
| 결과 확인하기 | **Recent activity**를 펼치면 최근 24시간의 결과가 표시됩니다. |

대화에서도 메시지 입력창 옆 **Auto Resume**를 눌러 예약을 관리할 수 있습니다. 한도가 일찍 풀렸다면 **Resume now**를 누르고 한 번 더 눌러 확인하세요. 꺼 둔 예약도 바로 재개할 수 있습니다. 이때도 필요한 계정 및 사용량 확인을 거칩니다.

![재개 시각 변경, 추가 지시, 즉시 재개 기능이 있는 대화 화면](assets/composer.png)

## 설정

**Settings → Plugins → Usage Auto Resume**을 여세요.

![백그라운드 에이전트와 제공자별 스위치가 있는 Paseo 설정 화면](assets/settings.png)

- **Automatic resume**에서 각 제공자는 기본적으로 켜져 있습니다. 제공자나 프로필을 끄면 해당 제공자나 프로필의 대기 중인 예약이 취소됩니다.
- **Resume background agents**는 기본적으로 꺼져 있습니다. 켜면 목록에서 숨겨진 백그라운드 에이전트와 백그라운드 작업공간의 에이전트도 포함합니다. 끄면 이들의 대기 중인 예약이 취소됩니다.
- **Continue prompt**에서 사용 한도가 풀릴 때 보낼 메시지를 바꿀 수 있습니다. **Reset to default**를 누르면 서브에이전트의 작업까지 이어가도록 요청하는 기본 메시지로 돌아갑니다. 플러그인은 상위 에이전트에게만 메시지를 보냅니다.

### 신뢰하는 게이트웨이

**게이트웨이를 신뢰하기 전에 사용량이 구독으로 처리되는지 직접 확인하세요.** 플러그인은 게이트웨이의 과금 방식을 확인할 수 없으며 자동 재개로 요금이 발생할 수 있습니다. 신뢰하는 게이트웨이를 쓰면 한도 안내를 따릅니다. codex-lb가 사용량 정보를 제공하면 함께 확인합니다.

1. Claude 또는 Codex 제공자의 **Trusted gateways → Configured endpoints**에서 주소를 확인하세요. 감지된 주소가 자동으로 신뢰되지는 않습니다.
2. 주소가 없다면 **Advanced → Trusted gateways**에서 제공자를 선택하고 **Add gateway**를 누르세요. 사용자 지정 경로를 포함한 기본 URL 전체를 입력하되 인증 키 등 비밀 정보는 제외하세요.
3. 해당 제공자에서 **Trust**를 누르세요. **⋯** 메뉴에서 주소를 수정하거나 신뢰를 해제할 수 있습니다. 신뢰를 해제하면 해당 주소를 쓰는 예약은 다음 확인 때 취소됩니다.

### Labs

**Retry after a provider overload**는 기본적으로 꺼져 있습니다. 켜면 Codex, Claude, Antigravity에서 제공자 과부하로 작업이 멈췄을 때 연속으로 최대 세 번 재시도합니다. 재시도에는 정해진 메시지를 사용합니다. 끄면 대기 중인 과부하 재시도가 취소됩니다.

일부 Antigravity 버전은 응답에 성공한 뒤에도 이전 오류를 다시 보고해 추가 재시도가 발생할 수 있습니다. [과부하 재시도 규칙](docs/behavior.md#labs-retry-after-a-provider-overload)을 참고하세요.

## 데이터와 과금

- **읽는 정보** — 에이전트 상태, 최근 한도 안내, 프롬프트 전송 시각과 CLI 로그인 정보를 읽습니다. OpenCode는 로컬 세션 데이터베이스와 필요시 인증 파일도 읽습니다.
- **저장하는 정보** — 데몬이 실행되는 컴퓨터에 예약, 추가 지시, 설정, 최근 활동과 세션 경로 충돌 기록을 저장합니다. 추가 지시는 전송 후 예약에서 삭제합니다. 로그인 토큰, 게이트웨이 키, OpenCode 키는 저장하거나 로그에 남기지 않습니다.
- **외부 통신과 비용** — 계정 확인을 위해 제공자에 요청을 보낼 수 있으며, 이때 모델을 사용하지 않습니다. 신뢰하는 codex-lb 게이트웨이에 사용량을 조회할 때는 해당 게이트웨이에 설정한 키를 함께 보냅니다. 재개 메시지와 추가 지시는 Paseo를 통해 기존 에이전트에게 전달됩니다. 재개된 작업은 도구를 사용할 수 있으며 요금이 발생할 수 있습니다.

## 업데이트와 제거

업데이트하려면 데몬이 실행되는 컴퓨터에서 다음 명령을 실행하세요.

```bash
paseo plugin update usage-auto-resume
```

플러그인과 설정을 제거하려면 다음 명령을 실행하세요.

```bash
paseo plugin remove usage-auto-resume
```

예약, 최근 활동과 세션 경로 충돌 기록까지 지우려면 Paseo 홈(기본값 `~/.paseo`) 아래의 `plugin-data/usage-auto-resume` 폴더를 삭제하세요.

## 도움말과 기여

다음 문서는 영어로 제공됩니다.

[문제 해결](docs/troubleshooting.md) · [예약 규칙과 데이터 접근](docs/behavior.md) · [개발 안내](CONTRIBUTING.md) · [아키텍처](docs/architecture/architecture.md) · [이슈](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues)

## 출처와 라이선스

[MIT](LICENSE). [서드파티 고지](THIRD_PARTY_NOTICES.md)를 참고하세요. [chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume), [paseo-continuity](https://github.com/keefeere/paseo-continuity), [paseo-limits](https://github.com/ortschun/paseo-limits), [paseo-defer](https://github.com/tomgrin10/paseo-defer)를 참고했습니다.
