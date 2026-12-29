<template>
  <Story
    title="Typography Sans"
    group="design-system"
  >
    <Variant title="Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'mb-3',
            'text-4xl font-bold tracking-wide font-sans',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-sans">
            Hello, world!
          </div>
          <div class="font-sans">
            こんにちは、世界！
          </div>
          <div class="font-sans">
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Quanlai Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-quanlai text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-quanlai">
            Hello, world!
          </div>
          <div class="font-quanlai">
            こんにちは、世界！
          </div>
          <div class="font-quanlai">
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Xiaolai Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-xiaolai text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-xiaolai">
            Hello, world!
          </div>
          <div class="font-xiaolai">
            こんにちは、世界！
          </div>
          <div class="font-xiaolai">
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Cute Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'mb-3',
            'text-4xl font-bold tracking-wide font-cuteen',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-cuteen">
            Hello, world!
          </div>
          <div class="font-cutejp">
            こんにちは、世界！
          </div>
          <div class="font-cutejp">
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Jura Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-jura text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-jura">
            Hello, world!
          </div>
          <div
            :class="[
              'font-jura',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            こんにちは、世界！
          </div>
          <div
            :class="[
              'font-jura',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Tech Sans">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-quicksand text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-quicksand">
            Hello, world!
          </div>
          <div
            :class="[
              'font-quicksand',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            こんにちは、世界！
          </div>
          <div
            :class="[
              'font-quicksand',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="Urbanist">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-urbanist text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-urbanist">
            Hello, world!
          </div>
          <div
            :class="[
              'font-quicksand',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            こんにちは、世界！
          </div>
          <div
            :class="[
              'font-quicksand',
              'w-fit',
              'bg-red-100',
              'dark:bg-red-900',
            ]"
          >
            你好，世界！
          </div>
        </div>
      </div>
    </Variant>

    <Variant title="M PLUS Rounded 1c">
      <div class="flex flex-col gap-1">
        <div
          :class="[
            'font-m-plus-rounded text-4xl font-bold tracking-wide',
            'mb-3',
          ]"
        >
          <span class="text-neutral-500 dark:text-neutral-400">Project</span> <span class="text-pink">AIRI</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="font-m-plus-rounded">
            Hello, world!
          </div>
          <div class="font-m-plus-rounded">
            こんにちは、世界！
          </div>
          <div class="font-m-plus-rounded">
            <span class="bg-red-100 dark:bg-red-900">你</span>好，世界！
          </div>
        </div>
      </div>
    </Variant>
  </Story>
</template>
