# Usage Auto Resume

**한도 리셋을 기다리는 일은 맡겨두세요.**

사용 한도로 멈춘 Codex·Claude·Antigravity·OpenCode 에이전트가 같은 대화에서 미완료 작업을 이어가도록 요청하는 [Paseo](https://paseo.sh) 플러그인입니다. 리셋 시각에 돌아와 “계속해”를 보낼 수고를 덜어줍니다.

[English](README.md)

![날짜별 자동 재개 예약과 추가 지시, background agent, 스위치, 최근 활동](assets/auto-resume.png)

샘플 예약을 사용한 실제 Paseo 웹 화면입니다. 재개 예정인 작업과 확인 대기 중인 작업, 그리고 최근 재개가 어떻게 끝났는지 함께 볼 수 있습니다.

- **같은 대화에서 이어서.** 지원하는 에이전트가 사용 한도로 멈추면 재개가 자동으로 예약됩니다.
- **다음 일정을 한눈에.** 여러 provider와 작업공간의 재개 일정을 모아 봅니다. 데몬이나 플러그인을 재시작해도 예약은 유지됩니다.
- **필요할 때만 조절.** 재개를 건너뛰거나, 시각을 옮기거나, 지시를 덧붙이거나, 바로 재개할 수 있습니다.

## 필요한 것

- **Paseo 데몬과 앱 0.16.0 이상**, **Settings → Plugins**에서 플러그인 활성화
- 데몬 호스트에 로그인되어 있거나, 과금 방식을 직접 확인한 [신뢰하는 게이트웨이](#설정)를 쓰도록 설정된 provider CLI. 데몬 호스트는 절전 상태에 들어가지 않아야 합니다.
- OpenCode 에이전트는 **OpenCode 2.2.2 이상**이 필요합니다.
- Paseo 0.17 이상에서는 Paseo가 요구하는 대로 Antigravity 사용자 지정 명령에 `acp`가 있어야 합니다. Paseo 0.16에서 시작한 Codex 에이전트를 Paseo 0.17 이상이 다시 열려면 Codex CLI 0.121.0 이상이 필요합니다.

| Provider | 보내기 전에 |
| --- | --- |
| Codex | ChatGPT 구독 사용량이 남았는지 확인합니다. 워크스페이스 액세스 토큰(`CODEX_ACCESS_TOKEN`)도 마찬가지입니다. |
| Claude | claude.ai 구독 사용량이 남았는지 확인합니다. 사용량을 읽을 수 없는 setup token(`CLAUDE_CODE_OAUTH_TOKEN`)은 한도 안내를 따릅니다. |
| Antigravity | 쿼터 조회 없이 한도 안내를 따릅니다. |
| OpenCode | Go: Go 사용량 창을 확인합니다. 무료 모델: OpenCode가 무료 사용 한도와 함께 기록한 리셋 시각까지 기다립니다. |

[신뢰하는 게이트웨이](#설정)를 거치는 Claude·Codex 에이전트는 한도 안내를 따릅니다. 게이트웨이 뒤의 구독은 플러그인이 확인할 수 없기 때문입니다. codex-lb 게이트웨이는 codex-lb가 알려 주는 사용량을 읽을 수 있으면 함께 확인합니다.

API 키나 다른 과금 경로로 쓰는 에이전트는 재개하지 않습니다. 다른 에이전트가 생성한 서브에이전트도 재개하지 않으며, 상위 에이전트가 관리합니다.

## 설치

```bash
paseo plugin install github:babo-jeonguk/paseo-usage-auto-resume
```

## 사용

1. 사이드바에서 **Auto Resume**를 여세요. 에이전트가 사용 한도에 걸리기 전까지는 목록이 비어 있습니다.
2. 평소처럼 에이전트를 사용하세요. 한도로 멈추면 목록에 재개 예약이 나타납니다.
3. 예약 시각이 되면 같은 대화에서 에이전트에게 이어서 진행하도록 요청합니다.

에이전트에게 직접 메시지를 보내거나 에이전트를 보관하면 재개 예약이 취소됩니다. 예약 시각에 에이전트가 권한 승인을 기다리고 있어도 취소됩니다.

목록의 각 예약에는 다음이 있습니다.

- **스위치:** 끄면 이번 재개를 건너뜁니다. 예정 시각 전에 다시 켤 수 있습니다.
- **+10m / 시각:** 10분 미루거나, 시각을 눌러 다른 시간을 입력합니다.
- **추가 지시(Extra instructions):** 이번 재개에 덧붙여 에이전트에게 전할 내용을 적습니다. 한 번만 전송됩니다.
- **열기:** 해당 대화로 이동합니다.

헤더의 스위치는 보이는 예약을 한꺼번에 끄거나 켭니다. 목록 아래 **Recent activity**에서 최근 24시간 동안 예약이 어떻게 끝났는지 볼 수 있습니다.

예약이 있는 대화에는 메시지 입력창 옆에 **Auto Resume** 버튼도 나타납니다. 대화를 떠나지 않고 그 예약을 관리할 수 있고, 한도가 일찍 풀렸다면 **Resume now**로 바로 재개할 수 있습니다.

![한도로 멈춘 대화의 Auto Resume 패널: 미루기 버튼, 추가 지시, Resume now](assets/composer.png)

예약이 확인 대기 중이라고 나오면, 아직 계정이나 사용량을 확인하지 못했다는 뜻입니다. 표시된 시각에 다시 확인합니다.

## 설정

**Settings → Plugins → Usage Auto Resume**을 여세요. 플러그인 페이지에 설정이 있습니다.

![background agent 스위치와 provider별 스위치·계정이 있는 설정 화면](assets/settings.png)

- **Providers:** provider별로 자동 재개를 켜거나 끕니다. `claude-main`, `codex-sub` 같은 프로필도 포함됩니다. 끄면 그 provider의 대기 중인 예약이 취소됩니다.
- **Trusted gateways** — 감지되거나 저장된 주소가 있는 Claude·Codex 제공자에만 이 항목이 보입니다. **Configured endpoints**에서 감지된 주소를 확인하세요. 항목이 없다면 **Advanced → Trusted gateways**에서 제공자를 선택한 뒤 **Add gateway**를 눌러 사용자 지정 경로를 포함한 기본 URL을 입력하세요. 주소에 인증 키를 넣지 마세요. 자동 재개 시 요금이 발생할 수 있으며 플러그인은 과금 방식을 확인할 수 없습니다. 구독으로 처리되는지 직접 확인한 뒤 신뢰하세요. 이 제공자에서 신뢰한 주소에만 체크 표시가 있는 방패가 붙습니다. **⋯** 메뉴에서 주소를 수정하거나 신뢰를 해제할 수 있습니다. 신뢰를 해제하면 해당 주소를 쓰는 예약은 다음 확인 때 취소됩니다.
- **Resume background agents:** 기본값은 꺼짐입니다. 켜면 Paseo가 목록에서 숨기는 에이전트와 백그라운드 워크스페이스의 에이전트도 재개합니다. 끄면 그 에이전트들의 대기 중인 예약이 취소됩니다.
- **Continue prompt:** 에이전트에게 보내는 메시지를 확인하고 바꿀 수 있습니다. **Reset to default**를 누르면 하위 에이전트까지 이어서 진행하도록 요청하는 기본 메시지로 돌아갑니다.

## 업데이트

```bash
paseo plugin update usage-auto-resume
```

## 제거

```bash
paseo plugin remove usage-auto-resume
```

플러그인 설정도 함께 지워집니다. 예약과 최근 기록은 Paseo 홈(기본값 `~/.paseo`)의 `plugin-data/usage-auto-resume`에 남으니, 함께 지우려면 이 폴더를 삭제하세요.

## 내 데이터

- 데몬 호스트에서 에이전트 상태, 최근 한도 안내와 최근 프롬프트를 보낸 시각, provider CLI 로그인 정보, OpenCode의 로컬 데이터베이스와 인증 파일을 읽습니다.
- Codex·Claude·OpenCode Go 사용량 확인은 provider의 계정 서비스에 요청하며, 모델을 실행하지 않습니다. 신뢰하는 codex-lb 게이트웨이는 그 게이트웨이용으로 설정된 키로 해당 게이트웨이에 사용량을 요청하며, 키는 저장하거나 로그에 남기지 않습니다. 로그인 토큰과 OpenCode의 Console·Go 키는 저장하거나 로그에 남기지 않습니다.
- OpenCode 무료 모델은 OpenCode가 로컬 데이터베이스에 기록한 한도 시각을 사용합니다.
- 세션 경로나 CLI의 불일치 등으로 플러그인이 충돌을 기록하면 에이전트 ID와 provider를 데몬 호스트에 저장합니다.
- 예약, 추가 지시, 바꾼 Continue prompt는 데몬 호스트에 저장합니다. 추가 지시는 전송한 뒤 지웁니다.
- 재개 메시지는 직접 보내는 메시지처럼 Paseo를 거쳐 기존 에이전트에게 전달됩니다.

## 더 보기

정확한 동작 규칙과 문제 해결은 [동작·데이터 접근 안내](docs/behavior.md)에, 기여 방법은 [개발·레지스트리 제출 안내](docs/development.md)에 있습니다. 상세 안내는 영어로 제공합니다. Provider 확대와 인계 아이디어는 [#3](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/3), [#4](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/4)에서 논의합니다.

## 출처와 라이선스

[MIT](LICENSE). [서드파티 고지](THIRD_PARTY_NOTICES.md)를 참고하세요. [chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume), [paseo-continuity](https://github.com/keefeere/paseo-continuity), [paseo-limits](https://github.com/ortschun/paseo-limits), [paseo-defer](https://github.com/tomgrin10/paseo-defer)를 참고했습니다.
